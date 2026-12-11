import type { ComponentChildren } from 'preact';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';

/** Minimal stroke icon set (24×24 grid), inlined to avoid an icon-font download. */
const PATHS: Record<string, string> = {
  select: 'M5 3l14 8-6 1.5L10 19z',
  warningSym: 'M12 3L22 20H2zM12 9v5M12 17h.01',
  symbol: 'M12 3L22 20H2zM12 9v5M12 17h.01',
  text: 'M5 6V4h14v2M12 4v16M9 20h6',
  barcode: 'M4 5v14M7 5v14M10 5v14M14 5v14M16 5v14M20 5v14',
  qr: 'M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h2v2h-2zM18 18h2v2h-2zM18 14h2v2M14 18v2h2',
  rect: 'M4 6h16v12H4z',
  ellipse: 'M12 5c4.4 0 8 3.1 8 7s-3.6 7-8 7-8-3.1-8-7 3.6-7 8-7z',
  line: 'M5 19L19 5',
  image: 'M4 5h16v14H4zM4 15l4-4 5 5 3-3 4 4M15 9h.01',
  table: 'M4 5h16v14H4zM4 10h16M4 15h16M10 5v14',
  undo: 'M9 14L4 9l5-5M4 9h11a5 5 0 010 10h-3',
  redo: 'M15 14l5-5-5-5M20 9H9a5 5 0 000 10h3',
  plus: 'M12 5v14M5 12h14',
  minus: 'M5 12h14',
  fit: 'M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5',
  print: 'M7 9V4h10v5M7 17H5a1 1 0 01-1-1v-5a2 2 0 012-2h12a2 2 0 012 2v5a1 1 0 01-1 1h-2M7 14h10v6H7z',
  download: 'M12 4v11M7 10l5 5 5-5M5 20h14',
  upload: 'M12 20V9M7 14l5-5 5 5M5 4h14',
  file: 'M14 3H6v18h12V7zM14 3v4h4',
  folder: 'M3 6h6l2 2h10v11H3z',
  save: 'M5 4h11l3 3v13H5zM8 4v5h7V4M8 20v-6h8v6',
  sun: 'M12 8a4 4 0 100 8 4 4 0 000-8zM12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4',
  moon: 'M20 14.5A8 8 0 019.5 4 8 8 0 1020 14.5z',
  eye: 'M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12zM12 9a3 3 0 100 6 3 3 0 000-6z',
  eyeOff: 'M3 3l18 18M10.6 5.1A10 10 0 0112 5c6.4 0 10 7 10 7a17 17 0 01-3.2 4M6.6 6.6A17 17 0 002 12s3.6 7 10 7a9.7 9.7 0 005.4-1.6M9.9 9.9a3 3 0 004.2 4.2',
  lock: 'M6 11h12v9H6zM8 11V8a4 4 0 018 0v3',
  unlock: 'M6 11h12v9H6zM8 11V8a4 4 0 017.5-2',
  trash: 'M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13',
  copy: 'M8 8h12v12H8zM4 16V4h12',
  grid: 'M4 4h16v16H4zM4 9.3h16M4 14.6h16M9.3 4v16M14.6 4v16',
  magnet: 'M6 4v8a6 6 0 0012 0V4h-4v8a2 2 0 01-4 0V4zM6 8h4M14 8h4',
  up: 'M12 19V5M6 11l6-6 6 6',
  down: 'M12 5v14M6 13l6 6 6-6',
  alignL: 'M4 4v16M8 7h10v4H8zM8 14h6v4H8z',
  alignC: 'M12 4v16M6 7h12v4H6zM8 14h8v4H8z',
  alignR: 'M20 4v16M6 7h10v4H6zM10 14h6v4h-6z',
  alignT: 'M4 4h16M7 8h4v10H7zM14 8h4v6h-4z',
  alignM: 'M4 12h16M7 6h4v12H7zM14 8h4v8h-4z',
  alignB: 'M4 20h16M7 6h4v10H7zM14 10h4v6h-4z',
  x: 'M6 6l12 12M18 6L6 18',
  chevL: 'M15 6l-6 6 6 6',
  chevR: 'M9 6l6 6-6 6',
  layers: 'M12 3l9 5-9 5-9-5zM3 13l9 5 9-5',
  data: 'M4 6c0-1.7 3.6-3 8-3s8 1.3 8 3-3.6 3-8 3-8-1.3-8-3zM4 6v12c0 1.7 3.6 3 8 3s8-1.3 8-3V6M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3',
  design: 'M12 20h9M16.5 3.5a2.1 2.1 0 013 3L7 19l-4 1 1-4z',
  logo: 'M3 7l9-4 9 4-9 4zM3 12l9 4 9-4M3 17l9 4 9-4',
  help: 'M12 21a9 9 0 110-18 9 9 0 010 18zM9.6 9.4a2.6 2.6 0 114.8 1.1c-.7.8-2.4 1.3-2.4 3M12 17h.01',
  user: 'M12 11a4 4 0 100-8 4 4 0 000 8zM5 21c0-4 3-6 7-6s7 2 7 6',
  rotate: 'M20.5 12a8.5 8.5 0 1 1-2.5-5.9M21 3v5h-5',
};

export function Icon({ name, size = 18 }: { name: keyof typeof PATHS | string; size?: number }) {
  return (
    <svg class="icon" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d={PATHS[name] ?? ''} />
    </svg>
  );
}

export function IconButton({ icon, label, onClick, active, disabled, kind }: {
  icon: string; label: string; onClick?: () => void; active?: boolean; disabled?: boolean; kind?: 'danger';
}) {
  return (
    <button type="button" class={`icon-btn${active ? ' active' : ''}${kind === 'danger' ? ' danger' : ''}`} title={label} aria-label={label} aria-pressed={active} disabled={disabled} onClick={onClick}>
      <Icon name={icon} />
    </button>
  );
}

export function Field({ label, children, wide }: { label: string; children: ComponentChildren; wide?: boolean }) {
  return <label class={`field${wide ? ' wide' : ''}`}><span>{label}</span>{children}</label>;
}

/** Numeric input that edits locally and commits on blur/Enter (no undo entry per keystroke). */
export function NumberField({ label, value, onChange, step = 0.5, min, max, suffix }: {
  label: string; value: number | undefined; onChange: (v: number) => void; step?: number; min?: number; max?: number; suffix?: string;
}) {
  const [text, setText] = useState(String(value ?? ''));
  const [focused, setFocused] = useState(false);
  const focusText = useRef<string | null>(null);
  // External changes (dragging on the canvas, undo) update the box — but never while the
  // user is typing in it: clobbering in-progress text ("1." → "1") was a real annoyance.
  useEffect(() => { if (!focused) setText(String(value === undefined ? '' : +value.toFixed(3))); }, [value, focused]);
  const commit = () => {
    // Clicking into the field and away without typing must not rewrite the value merely
    // because the DISPLAY is rounded to 3 decimals.
    if (focusText.current !== null && text === focusText.current) { setText(String(value === undefined ? '' : +value.toFixed(3))); return; }
    const n = Number(text);
    if (text.trim() === '' || !Number.isFinite(n)) { setText(String(value ?? '')); return; }
    const clamped = Math.min(max ?? Infinity, Math.max(min ?? -Infinity, n));
    // Always show what was applied: a clamp that lands on the current value would otherwise leave the typed text.
    setText(String(+clamped.toFixed(3)));
    if (clamped !== value) onChange(clamped);
  };
  return (
    <Field label={label}>
      <div class="num">
        <input
          type="number" inputMode="decimal" step={step} min={min} max={max} value={text}
          onInput={(e) => setText((e.target as HTMLInputElement).value)}
          onFocus={() => { setFocused(true); focusText.current = text; }}
          onBlur={() => { setFocused(false); commit(); focusText.current = null; }}
          onKeyDown={(e) => { if (e.key === 'Enter') { commit(); (e.currentTarget as HTMLInputElement).blur(); } }}
        />
        {suffix && <em>{suffix}</em>}
      </div>
    </Field>
  );
}

export function TextField({ label, value, onChange, multiline, placeholder, wide, mono, password }: {
  label: string; value: string; onChange: (v: string) => void; multiline?: boolean; placeholder?: string; wide?: boolean; mono?: boolean; password?: boolean;
}) {
  // Controlled directly by `value`: no local copy that could lag behind fast typing.
  const props = {
    value, placeholder, class: mono ? 'mono' : undefined,
    onInput: (e: Event) => onChange((e.target as HTMLInputElement).value),
  };
  return <Field label={label} wide={wide}>{multiline ? <textarea rows={3} {...props} /> : password ? <input {...props} type="password" autocomplete="off" /> : <input {...props} />}</Field>;
}

/**
 * Text input that edits locally and commits on blur/Enter — for fields where every
 * keystroke would otherwise spend history entries (and can transiently hold invalid
 * values). Empty text reverts instead of committing when `allowEmpty` is false.
 */
export function CommitTextField({ label, value, onChange, wide, placeholder, allowEmpty = true }: {
  label: string; value: string; onChange: (v: string) => void; wide?: boolean; placeholder?: string; allowEmpty?: boolean;
}) {
  const [text, setText] = useState(value);
  const [focused, setFocused] = useState(false);
  useEffect(() => { if (!focused) setText(value); }, [value, focused]);
  const commit = () => {
    if (!allowEmpty && !text.trim()) { setText(value); return; }
    if (text !== value) onChange(text);
  };
  return (
    <Field label={label} wide={wide}>
      <input
        value={text} placeholder={placeholder}
        onInput={(e) => setText((e.target as HTMLInputElement).value)}
        onFocus={() => setFocused(true)}
        onBlur={() => { setFocused(false); commit(); }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') (e.currentTarget as HTMLInputElement).blur();
          if (e.key === 'Escape') { e.preventDefault(); setText(value); (e.currentTarget as HTMLInputElement).blur(); }
        }}
      />
    </Field>
  );
}

export function Select<T extends string>({ label, value, options, onChange }: {
  label: string; value: T; options: (T | [T, string])[]; onChange: (v: T) => void;
}) {
  return (
    <Field label={label}>
      <select value={value} onChange={(e) => onChange((e.target as HTMLSelectElement).value as T)}>
        {options.map((o) => { const [v, l] = Array.isArray(o) ? o : [o, o]; return <option key={v} value={v}>{l}</option>; })}
      </select>
    </Field>
  );
}

export function Toggle({ label, checked, onChange }: { label: string; checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <label class="toggle">
      <input type="checkbox" checked={checked} onChange={(e) => onChange((e.target as HTMLInputElement).checked)} />
      <span class="track" aria-hidden="true" />
      {label}
    </label>
  );
}

export function ColorField({ label, value, onChange, allowNone }: { label: string; value?: string; onChange: (v: string) => void; allowNone?: boolean }) {
  const none = !value || value === 'none' || value === 'transparent';
  return (
    <Field label={label}>
      <div class="color">
        <input type="color" value={none ? '#ffffff' : value} onInput={(e) => onChange((e.target as HTMLInputElement).value)} />
        {allowNone && <button type="button" class={`chip${none ? ' active' : ''}`} onClick={() => onChange('none')}>None</button>}
      </div>
    </Field>
  );
}

export function Modal({ title, onClose, children, footer, wide }: { title: string; onClose: () => void; children: ComponentChildren; footer?: ComponentChildren; wide?: boolean }) {
  const boxRef = useRef<HTMLDivElement>(null);
  // Latest callback in a ref: parents pass a fresh closure every render, and depending on
  // it would re-run this effect (restoring focus to the trigger!) on every keystroke.
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  useEffect(() => {
    const prior = document.activeElement as HTMLElement | null;
    const k = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { onCloseRef.current(); return; }
      // Keep Tab inside the dialog: focusable descendants cycle within the modal.
      if (e.key !== 'Tab' || !boxRef.current) return;
      const items = [...boxRef.current.querySelectorAll<HTMLElement>('button, input, select, textarea, a[href], [tabindex]:not([tabindex="-1"])')]
        .filter((el) => !el.hasAttribute('disabled') && el.offsetParent !== null);
      if (!items.length) return;
      const first = items[0]!, last = items[items.length - 1]!;
      // Focus outside the dialog (e.g. a click on padding left it on <body>): pull Tab
      // back inside instead of letting it walk the page behind the modal.
      if (!boxRef.current.contains(document.activeElement)) { e.preventDefault(); (e.shiftKey ? last : first).focus(); }
      else if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    };
    addEventListener('keydown', k);
    boxRef.current?.focus();
    return () => {
      removeEventListener('keydown', k);
      // The opener may have unmounted in the same commit (menu button): fall back to a
      // stable landmark instead of dropping focus on <body>.
      if (prior && prior !== (document.body as unknown as HTMLElement) && (prior as HTMLElement).isConnected) prior.focus();
      else document.querySelector<HTMLElement>('.topbar button, .topbar input, main button')?.focus();
    };
  }, []);
  return (
    <div class="modal-backdrop" onPointerDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div ref={boxRef} tabIndex={-1} class={`modal${wide ? ' wide' : ''}`} role="dialog" aria-modal="true" aria-label={title}>
        <header><h2>{title}</h2><IconButton icon="x" label="Close" onClick={onClose} /></header>
        <div class="modal-body">{children}</div>
        {footer && <footer>{footer}</footer>}
      </div>
    </div>
  );
}

export type CtxMenuItem =
  | { label: string; icon?: string; shortcut?: string; disabled?: boolean; danger?: boolean; onClick: () => void }
  | { separator: true };

/** Right-click menu: fixed at the pointer, clamped to the viewport, closes on outside click/Esc/scroll. */
export function ContextMenu({ x, y, items, onClose }: { x: number; y: number; items: CtxMenuItem[]; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ x, y });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    setPos({ x: Math.max(8, Math.min(x, innerWidth - r.width - 8)), y: Math.max(8, Math.min(y, innerHeight - r.height - 8)) });
  }, [x, y]);
  useEffect(() => {
    const onDown = (e: PointerEvent) => {
      if (!(e.target as HTMLElement | null)?.closest?.('.context-menu')) onClose();
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); onClose(); } };
    const onScrollOrResize = (e?: Event) => {
      // Scrolling the menu itself (long menus scroll internally) must not close it.
      if ((e?.target as HTMLElement | null)?.closest?.('.context-menu')) return;
      onClose();
    };
    addEventListener('pointerdown', onDown);
    addEventListener('keydown', onKey, true); // capture: consume Escape before the designer's global handler clears the selection
    addEventListener('scroll', onScrollOrResize, true);
    addEventListener('resize', onScrollOrResize);
    return () => {
      removeEventListener('pointerdown', onDown);
      removeEventListener('keydown', onKey, true);
      removeEventListener('scroll', onScrollOrResize, true);
      removeEventListener('resize', onScrollOrResize);
    };
  }, [onClose]);
  return (
    <div ref={ref} class="menu context-menu" role="menu" style={{ left: `${pos.x}px`, top: `${pos.y}px` }}>
      {items.map((item, i) => 'separator' in item
        ? <hr key={i} />
        : (
          <button
            key={i} type="button" role="menuitem" class={item.danger ? 'ctx-danger' : ''} disabled={item.disabled}
            onClick={() => { onClose(); item.onClick(); }}
          >
            {item.icon && <Icon name={item.icon} size={15} />}
            <span>{item.label}</span>
            {item.shortcut && <kbd>{item.shortcut}</kbd>}
          </button>
        ))}
    </div>
  );
}
