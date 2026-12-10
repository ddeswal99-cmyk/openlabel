import { describe, expect, it } from 'vitest';
import { collectDeclarative, contributionSummary, declarativeErrors, validateManifest, type PluginManifest } from '../src/index.js';

const m = (contributes: Record<string, unknown>) => validateManifest({
  id: 'acme.pack', version: '1.0.0', displayName: 'Acme', engines: { openlabel: '>=0.3.0' }, apiVersion: 1, contributes,
}).manifest as PluginManifest;
const errs = (c: Record<string, unknown>) => declarativeErrors(m(c)).join(' | ');

describe('declarative contributions', () => {
  it('validates stock presets like the wizard and document validator do', () => {
    expect(errs({ stockPresets: [{ id: 'a', group: 'Thermal roll', label: 'A', width: 58, height: 40 }] })).toBe('');
    expect(errs({ stockPresets: [{ id: 'a', group: 'Roll', label: 'A', width: 58, height: 40 }] })).toMatch(/group must be/);
    expect(errs({ stockPresets: [{ id: 'a', group: 'Sheet', label: 'A', width: 0, height: 40 }] })).toMatch(/width\/height/);
    expect(errs({ stockPresets: [{ id: 'a', group: 'Sheet', label: 'A', width: 10, height: 10, columns: 1.5 }] })).toMatch(/columns/);
    expect(errs({ stockPresets: [{ id: 'a', group: 'Tag', label: 'A', width: 10, height: 10, margin: { top: 0, right: 5, bottom: 0, left: 5 } }] })).toMatch(/no design area/);
  });
  it('templates need exactly one safe source', () => {
    expect(errs({ templates: [{ id: 't', name: 'T', file: 't.json' }] })).toBe('');
    expect(errs({ templates: [{ id: 't', name: 'T' }] })).toMatch(/exactly one of file/);
    expect(errs({ templates: [{ id: 't', name: 'T', file: '../t.json' }] })).toMatch(/inside the plugin/);
  });
  it('phrases need a language code and string values', () => {
    expect(errs({ phrases: [{ id: 'p', lang: 'pt-BR', strings: { Print: 'Imprimir' } }] })).toBe('');
    expect(errs({ phrases: [{ id: 'p', lang: 'Portuguese', strings: {} }] })).toMatch(/language code/);
    expect(errs({ phrases: [{ id: 'p', lang: 'de', strings: { Print: 3 } }] })).toMatch(/must be strings/);
  });
  it('themes only set known tokens to plain colours (no CSS injection)', () => {
    expect(errs({ themes: [{ id: 't', label: 'T', base: 'dark', colors: { '--accent': '#ff0', '--bg': 'hsl(200 20% 10%)' } }] })).toBe('');
    for (const bad of ['url(x)', 'red;background:url(x)', 'var(--x)', 'expression(alert(1))', '#ff0} body{display:none']) {
      expect(errs({ themes: [{ id: 't', label: 'T', base: 'dark', colors: { '--accent': bad } }] }), bad).toMatch(/must be a colour/);
    }
    expect(errs({ themes: [{ id: 't', label: 'T', base: 'dark', colors: { 'background': '#000' } }] })).toMatch(/not a theme token/);
    expect(errs({ themes: [{ id: 't', label: 'T', base: 'sepia', colors: { '--bg': '#000' } }] })).toMatch(/base must be/);
  });
  it('collects with qualified ids and summarises', () => {
    const man = m({ stockPresets: [{ id: 'a', group: 'Tag', label: 'A', width: 10, height: 10 }], templates: [{ id: 't', name: 'T', file: 't.json' }], themes: [{ id: 'x', label: 'X', base: 'light', colors: { '--bg': ' #fff ' } }] });
    const c = collectDeclarative(man);
    expect(c.stockPresets[0]).toMatchObject({ id: 'acme.pack:a', pluginId: 'acme.pack' });
    expect(c.templates[0]).toMatchObject({ id: 'plugin:acme.pack:t', description: 'From Acme' });
    expect(c.themes[0]!.colors['--bg']).toBe('#fff');
    expect(contributionSummary(man)).toEqual(['1 stock preset', '1 template', '1 theme']);
  });
});
