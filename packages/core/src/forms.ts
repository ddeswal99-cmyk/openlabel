/** Data-entry forms (Intelligent Forms): validation + record resolution. */

import type { FormDef, FormField } from './types.js';

export interface FormValidationError { field: string; message: string }

export type FormValues = Record<string, string | number | boolean>;

/** Checkbox values arrive as booleans or as strings ("true"/"false"/"1"/"0"/…): parse, don't Boolean() them. */
export function parseCheckbox(v: unknown): boolean {
  if (typeof v === 'boolean') return v;
  if (typeof v === 'string') {
    const s = v.trim().toLowerCase();
    if (['true', '1', 'yes', 'on'].includes(s)) return true;
    if (['false', '0', 'no', 'off', ''].includes(s)) return false;
  }
  return Boolean(v);
}

export function defaultValues(form: FormDef): FormValues {
  const out: FormValues = {};
  for (const f of form.fields) {
    if (f.default !== undefined) out[f.name] = f.type === 'checkbox' ? parseCheckbox(f.default) : f.default;
  }
  return out;
}

export function validateField(field: FormField, value: unknown): string | null {
  // A required checkbox must be ticked: `false` is as empty as a blank text box.
  const empty = value === undefined || value === null || value === ''
    || (field.type === 'number' && typeof value === 'string' && value.trim() === '')
    || (field.type === 'checkbox' && parseCheckbox(value) === false && value !== undefined && value !== null && value !== '');
  if (field.required && empty) return `${field.label ?? field.name} is required`;
  if (empty) return null;
  switch (field.type) {
    case 'number': {
      const n = Number(value);
      if (Number.isNaN(n)) return `${field.label ?? field.name} must be a number`;
      if (field.min !== undefined && n < field.min) return `${field.label ?? field.name} must be ≥ ${field.min}`;
      if (field.max !== undefined && n > field.max) return `${field.label ?? field.name} must be ≤ ${field.max}`;
      break;
    }
    case 'date':
      if (Number.isNaN(Date.parse(String(value)))) return `${field.label ?? field.name} must be a date`;
      break;
    case 'select':
      if (field.options && !field.options.includes(String(value))) return `${field.label ?? field.name} is not a valid option`;
      break;
    default:
      break;
  }
  if (field.pattern) {
    let re: RegExp;
    // Patterns can come from an inline (caller-supplied) form: refuse the shapes that backtrack
    // exponentially (a quantified group containing a quantifier, or backreferences) and bound
    // the input, so validation cannot stall the server.
    if (typeof field.pattern !== 'string' || field.pattern.length > 200 || isUnsafePattern(field.pattern)) {
      return `${field.label ?? field.name} has an unsupported validation pattern (nested repetition or too long)`;
    }
    if (String(value).length > 1000) return `${field.label ?? field.name} is too long to validate (max 1000 characters)`;
    try { re = new RegExp(field.pattern); } catch { return `${field.label ?? field.name} has an invalid validation pattern`; }
    if (!re.test(String(value))) return `${field.label ?? field.name} does not match ${field.pattern}`;
  }
  return null;
}

/** Patterns that can backtrack exponentially: a repeated group anywhere while some group holds a
 *  quantifier or alternation (`(a+)+`, `((a+))+`, `(a|aa)*`), or a backreference. Coarse on purpose. */
const isUnsafePattern = (p: string): boolean =>
  /\\[1-9]/.test(p) || (/\)\s*(?:[+*]|\{\d+,)/.test(p) && /\((?:[^)\\]|\\.)*(?:[+*|]|\{\d+,)/.test(p));

export function validateForm(form: FormDef, values: FormValues): FormValidationError[] {
  const errors: FormValidationError[] = [];
  // A field's own default satisfies `required`: recordFromForm applies the same defaults.
  const effective = { ...defaultValues(form), ...values };
  for (const f of form.fields) {
    const message = validateField(f, effective[f.name]);
    if (message) errors.push({ field: f.name, message });
  }
  return errors;
}

/** Merge form values into a data record, coercing numbers/booleans. */
export function valuesToRecord(form: FormDef, values: FormValues): Record<string, unknown> {
  const record: Record<string, unknown> = {};
  for (const f of form.fields) {
    const v = values[f.name];
    if (v === undefined) continue;
    // A cleared number box (empty or whitespace) is omitted when required (validation
    // refuses it) and falls back to the field default when optional — never Number('')=0.
    if (f.type === 'number' && typeof v === 'string' && v.trim() === '') {
      if (!f.required && f.default !== undefined && String(f.default).trim() !== '') record[f.name] = Number(f.default);
      continue;
    }
    if (f.type === 'number') record[f.name] = Number(v);
    else if (f.type === 'checkbox') record[f.name] = parseCheckbox(v);
    else record[f.name] = v;
  }
  return record;
}
