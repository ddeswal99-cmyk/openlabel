import { useEffect, useRef, useState } from 'preact/hooks';
import { lastStableReading, type FormDef, type FormField, type FormValues } from '@openlabel/core';
import { readLocal } from '../store';
import { firstScaleTransport } from '../transports';
import { Field, Icon } from '../ui';

/** Downscale a picture to at most `max` px on its long side and return a JPEG data URL. */
export function toJpegDataUrl(source: CanvasImageSource, w: number, h: number, max = 800): string {
  const k = Math.min(1, max / Math.max(w, h));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(w * k));
  canvas.height = Math.max(1, Math.round(h * k));
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL('image/jpeg', 0.85);
}

/** Camera capture (getUserMedia) with a file-picker fallback. */
export function CaptureField({ value, onChange }: { value?: string; onChange: (dataUrl: string) => void }) {
  const video = useRef<HTMLVideoElement>(null);
  const stream = useRef<MediaStream | null>(null);
  const [live, setLive] = useState(false);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState('');
  const stop = () => { stream.current?.getTracks().forEach((t) => t.stop()); stream.current = null; setLive(false); };
  const cancelled = useRef(false);
  useEffect(() => () => { cancelled.current = true; stop(); }, []);

  const start = async () => {
    if (starting || live) return; // a second click while getUserMedia is pending would leak the first stream
    cancelled.current = false;
    setStarting(true);
    setError('');
    try {
      const got = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' }, audio: false });
      // Unmounted while the permission prompt was pending: stop the stream we just got
      // instead of leaking a live camera with no UI attached.
      if (cancelled.current) { got.getTracks().forEach((t) => t.stop()); return; }
      stream.current = got;
      setLive(true);
      requestAnimationFrame(() => { if (video.current) { video.current.srcObject = stream.current; void video.current.play(); } });
    } catch (e) { setError(`Camera unavailable: ${(e as Error).message}`); }
    finally { setStarting(false); }
  };
  const snap = () => {
    const v = video.current;
    if (!v || !v.videoWidth) { setError('Camera is not ready yet'); return; }
    onChange(toJpegDataUrl(v, v.videoWidth, v.videoHeight));
    stop();
  };
  return (
    <div class="capture">
      {live && <video ref={video} playsInline muted data-testid="camera" />}
      {value && !live && <img src={value} alt="Captured" data-testid="captured" />}
      <div class="btn-row">
        {live
          ? <><button type="button" class="btn primary small" onClick={snap}><Icon name="image" size={14} /> Capture</button><button type="button" class="btn small" onClick={stop}>Cancel</button></>
          : <button type="button" class="btn small" disabled={starting} onClick={start}><Icon name="image" size={14} /> {starting ? 'Starting…' : value ? 'Retake' : 'Take photo'}</button>}
        <label class="btn small file-btn" style="margin:0">
          <Icon name="upload" size={14} /> Choose file
          <input type="file" accept="image/*" capture="environment" hidden onChange={async (e) => {
            const input = e.target as HTMLInputElement;
            const f = input.files?.[0];
            input.value = '';
            if (!f) return;
            setError('');
            try {
              if (f.size > 20 * 1024 * 1024) throw new Error('Image is larger than 20 MB');
              const bmp = await createImageBitmap(f);
              onChange(toJpegDataUrl(bmp, bmp.width, bmp.height));
              bmp.close();
            } catch (err) { setError(`Could not read that image: ${(err as Error).message}`); }
          }} />
        </label>
        {value && <button type="button" class="btn small" onClick={() => onChange('')}>Clear</button>}
      </div>
      {error && <small class="warn">{error}</small>}
    </div>
  );
}

interface SerialPortLike {
  open(o: { baudRate: number }): Promise<void>;
  close(): Promise<void>;
  readable: ReadableStream<Uint8Array> | null;
}

/** Read a weight from a serial scale (Web Serial: Chrome/Edge). The value stays editable by hand. */
export function ScaleField({ value, onChange, unit }: { value: string; onChange: (v: string) => void; unit?: string }) {
  // A reading takes ~2.5 s to arrive; applying it must go through the LATEST onChange
  // (whose closure sees current sibling values), not the one captured when Read was clicked.
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const cancelled = useRef(false);
  useEffect(() => () => { cancelled.current = true; }, []);
  const [busy, setBusy] = useState(false);
  const [qzBusy, setQzBusy] = useState(false);
  const [info, setInfo] = useState('');
  const supported = typeof navigator !== 'undefined' && 'serial' in navigator;
  const read = async () => {
    setBusy(true);
    setInfo('');
    let port: SerialPortLike | undefined;
    try {
      const serial = (navigator as unknown as { serial: { requestPort(): Promise<SerialPortLike> } }).serial;
      port = await serial.requestPort();
      await port.open({ baudRate: Number(readLocal('openlabel:baud') ?? 9600) });
      const reader = port.readable!.getReader();
      const decoder = new TextDecoder();
      let text = '';
      const deadline = Date.now() + 2500;
      // Scales stream continuously: gather ~2.5 s and keep the last stable reading.
      while (Date.now() < deadline) {
        const timeout = new Promise<{ done: true; value: undefined }>((r) => setTimeout(() => r({ done: true, value: undefined }), Math.max(50, deadline - Date.now())));
        const { value: chunk, done } = await Promise.race([reader.read(), timeout]);
        if (done) break;
        text += decoder.decode(chunk);
      }
      await reader.cancel().catch(() => undefined);
      try { reader.releaseLock(); } catch { /* already released */ }
      if (cancelled.current) return;
      const reading = lastStableReading(text);
      if (!reading) setInfo('No weight received. Check cable, baud rate and that the scale streams data.');
      else {
        onChangeRef.current(String(reading.value));
        setInfo(`${reading.value} ${reading.unit}${reading.stable ? '' : ' (unstable)'}`);
      }
    } catch (e) { setInfo(`Scale: ${(e as Error).message}`); }
    finally { try { await port?.close(); } catch { /* already closed */ } if (!cancelled.current) setBusy(false); }
  };
  /** Same reading via a print plugin's serial bridge (e.g. QZ Tray) — works without Web Serial. */
  const readQz = async () => {
    setQzBusy(true);
    setInfo('');
    let bridgeLabel = 'serial bridge';
    try {
      const bridge = await firstScaleTransport();
      if (!bridge) throw new Error('No installed print plugin offers a serial bridge (install the QZ Tray plugin)');
      bridgeLabel = bridge.label;
      const { port, text } = await bridge.readScale(Number(readLocal('openlabel:baud') ?? 9600));
      const reading = lastStableReading(text);
      if (!reading) setInfo(`No weight received via QZ Tray (${port}). Check cable, baud rate and that the scale streams data.`);
      else {
        onChangeRef.current(String(reading.value));
        setInfo(`${reading.value} ${reading.unit}${reading.stable ? '' : ' (unstable)'} · via ${bridgeLabel} ${port}`);
      }
    } catch (e) { setInfo(`QZ scale: ${(e as Error).message}`); }
    finally { setQzBusy(false); }
  };
  return (
    <div class="scale">
      <div class="num">
        <input type="text" inputMode="decimal" value={value} onInput={(e) => onChange((e.target as HTMLInputElement).value)} placeholder="Weight" />
        {unit && <em>{unit}</em>}
      </div>
      <button type="button" class="btn small" disabled={busy || qzBusy || !supported} title={supported ? 'Read from a serial scale' : 'Web Serial needs Chrome or Edge'} onClick={read}>
        {busy ? 'Reading…' : 'Read scale'}
      </button>
      <button type="button" class="btn small" disabled={busy || qzBusy} title="Read via a print plugin's serial bridge (works in any browser)" onClick={readQz}>
        {qzBusy ? 'Reading…' : 'Read via QZ Tray'}
      </button>
      {info && <small class="hint">{info}</small>}
    </div>
  );
}

/** The operator-facing inputs of a document's form. Shared by the designer and the standalone form page. */
export function FormFields({ form, values, errors, onChange }: {
  form: FormDef; values: FormValues; errors: Record<string, string>; onChange: (name: string, value: string | number | boolean) => void;
}) {
  return (
    <>
      {form.fields.map((f: FormField) => (
        <Field key={f.name} label={`${f.label ?? f.name}${f.required ? ' *' : ''}`} wide>
          {f.type === 'select'
            ? <select value={String(values[f.name] ?? '')} onChange={(e) => onChange(f.name, (e.target as HTMLSelectElement).value)}><option value="">Choose…</option>{(f.options ?? []).map((o) => <option key={o}>{o}</option>)}</select>
            : f.type === 'checkbox'
              ? <input type="checkbox" checked={!!values[f.name]} onChange={(e) => onChange(f.name, (e.target as HTMLInputElement).checked)} />
              : f.type === 'image'
                ? <CaptureField value={String(values[f.name] ?? '')} onChange={(v) => onChange(f.name, v)} />
                : f.type === 'scale'
                  ? <ScaleField value={String(values[f.name] ?? '')} onChange={(v) => onChange(f.name, v)} unit={f.help} />
                  : <input type={(f.type === 'number' ? 'number' : f.type === 'date' ? 'date' : 'text') as 'text'} autoComplete="off" placeholder={f.type === 'barcode' ? 'Scan…' : f.help}
                    value={String(values[f.name] ?? '')} onInput={(e) => {
                      const raw = (e.target as HTMLInputElement).value;
                      // An emptied number box stays empty (so "required" still applies); Number('') would be 0.
                      onChange(f.name, f.type === 'number' && raw.trim() !== '' ? Number(raw) : raw);
                    }} />}
          {errors[f.name] && <small class="warn">{errors[f.name]}</small>}
        </Field>
      ))}
    </>
  );
}
