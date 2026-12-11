/**
 * Document linter. `validateDocument` checks structure; `lintDocument` adds the semantic
 * problems that would otherwise only show up as a broken object or a failed job:
 * malformed conditions, barcode data that the symbology rejects, unknown symbols,
 * and malformed automations. The server exposes it as `POST /api/validate`.
 */
import type { Automation, AutomationAction, LabelDocument, LabelObject, TemplateDef } from './types.js';
import { AUTOMATION_ACTIONS } from './automation.js';
import { validateDocument } from './document.js';
import { conditionError } from './expr.js';
import { isKnownSymbology, validateBarcodeData } from './symbologies.js';
import { getSymbol } from './shapes.js';
import { isSafeColorString } from './colors.js';
import { isKnownObjectType, pluginIdOf } from './registry.js';

export interface LintIssue { level: 'error' | 'warning'; objectId?: string; where: string; message: string }
export interface LintResult { errors: LintIssue[]; warnings: LintIssue[]; valid: boolean }

const EVENTS = ['beforePrint', 'afterPrint', 'onError'];
const ACTIONS = AUTOMATION_ACTIONS.map((d) => d.type);
const ACTION_FIELDS: Record<string, string[]> = {
  set: ['field', 'value'], require: ['condition', 'message'], log: ['message'],
  webhook: ['url'], email: ['to', 'subject', 'body'], sql: ['connection', 'statement'],
};

export function lintDocument(doc: LabelDocument): LintResult {
  const issues: LintIssue[] = validateDocument(doc).map((message) => ({ level: 'error' as const, where: 'document', message }));

  const condition = (expr: unknown, where: string, objectId?: string) => {
    if (typeof expr !== 'string' || !expr.trim()) return;
    const err = conditionError(expr);
    if (err) issues.push({ level: 'warning', where, objectId, message: `Condition ${JSON.stringify(expr)} is invalid: ${err}` });
  };

  // Structural problems are already reported by validateDocument; the checks below skip
  // anything malformed instead of throwing, so a bad document is a 4xx answer, never a 500.
  const list = <T>(v: unknown): T[] => (Array.isArray(v) ? v.filter((x) => !!x && typeof x === 'object') as T[] : []);
  const str = (v: unknown) => (typeof v === 'string' ? v : '');

  if (typeof doc?.data?.filter === 'string') condition(doc.data.filter, 'data.filter');
  const templates = list<TemplateDef>(doc?.templates);
  for (const [i, tpl] of templates.entries()) condition(tpl.when, `templates[${i}] ("${tpl.name ?? tpl.id}")`);

  const objects = [...list<LabelObject>(doc?.objects), ...templates.flatMap((t) => list<LabelObject>(t.objects))];
  for (const o of objects) {
    const id = o.id;
    const where = String(o.name ?? id);
    if (!isKnownObjectType(o.type)) {
      const plugin = pluginIdOf(o.type);
      issues.push({ level: 'warning', objectId: id, where, message: plugin ? `Needs plugin ${plugin} (object type '${o.type}'); it is not drawn or printed without it` : `Unknown object type '${o.type}' is not drawn` });
    }
    if (typeof o.visible === 'string') condition(o.visible, `${where}.visible`, id);
    for (const [i, rule] of list<{ when?: unknown }>(o.rules).entries()) condition(rule.when, `${where}.rules[${i}].when`, id);
    if (o.type === 'barcode' && !isKnownSymbology(o.symbology)) issues.push({ level: 'warning', objectId: id, where, message: `Unknown symbology '${o.symbology}'` });
    if (o.type === 'barcode' && typeof o.data === 'string' && !o.data.includes('{')) {
      const err = validateBarcodeData(o.symbology, o.data);
      if (err) issues.push({ level: 'warning', objectId: id, where, message: err });
    }
    if (o.type === 'symbol' && typeof o.symbol === 'string' && !o.symbol.includes('{') && !getSymbol(o.symbol)) {
      const plugin = pluginIdOf(o.symbol);
      issues.push({ level: 'warning', objectId: id, where, message: plugin ? `Needs plugin ${plugin} (symbol '${o.symbol}'); it is not printed without it` : `Unknown symbol '${o.symbol}'` });
    }
    // Invalid colour strings silently render black in the inspector/printers: warn at lint.
    const rec = o as unknown as Record<string, unknown>;
    const colorFields: [string, unknown][] = [['color', rec.color], ['fill', rec.fill], ['stroke', rec.stroke]];
    for (const [k, v] of colorFields) {
      if (typeof v === 'string' && v !== 'none' && !isSafeColorString(v)) issues.push({ level: 'warning', objectId: id, where, message: `Invalid ${k} colour '${v}' (renders as black)` });
    }
    if (o.type === 'table' && (!Array.isArray(o.cells) || !o.cells.length)) issues.push({ level: 'warning', objectId: id, where, message: 'Table has no cells' });
  }

  for (const [i, a] of list<Automation>(doc?.automations).entries()) {
    const where = `automations[${i}]`;
    const known = EVENTS.includes(a.on);
    if (!known) issues.push({ level: 'error', where, message: `Unknown event '${a.on}' (use ${EVENTS.join(', ')})` });
    if (!Array.isArray(a.actions) || !a.actions.length) issues.push({ level: 'error', where, message: 'Automation has no actions' });
    if (a.when) condition(a.when, `${where}.when`);
    for (const [j, action] of list<AutomationAction>(a.actions).entries()) {
      const at = `${where}.actions[${j}]`;
      const def = AUTOMATION_ACTIONS.find((d) => d.type === action.type);
      if (!def) { issues.push({ level: 'error', where: at, message: `Unknown action '${str(action.type)}' (use ${ACTIONS.join(', ')})` }); continue; }
      // An action outside its phase would be accepted and then silently never run.
      if (known && !def.phase.includes(a.on)) issues.push({ level: 'error', where: at, message: `'${action.type}' cannot run on ${a.on} (allowed: ${def.phase.join(', ')})` });
      for (const field of ACTION_FIELDS[action.type]!) {
        const v = (action as Record<string, unknown>)[field];
        // `set` may legitimately write an empty value; every other required field must be filled in.
        const blank = typeof v === 'string' && !v.trim() && !(action.type === 'set' && field === 'value') && !(action.type === 'email' && field === 'body');
        if (!(field in action) || v === undefined || v === null || blank) issues.push({ level: 'error', where: at, message: `${action.type} needs '${field}'` });
      }
      if (action.type === 'webhook' && typeof action.url === 'string') {
        try { new URL(action.url.startsWith('{') ? 'https://placeholder.invalid' : action.url); }
        catch { issues.push({ level: 'error', where: at, message: `webhook url is not a valid URL` }); }
      }
      if (action.type === 'require') condition(action.condition, `${at}.condition`);
    }
  }

  const errors = issues.filter((x) => x.level === 'error');
  return { errors, warnings: issues.filter((x) => x.level === 'warning'), valid: errors.length === 0 };
}
