/** Data-entry forms (Intelligent Forms): validation + record resolution. */

import type { FormDef, FormField } from './types.js';

export interface FormValidationError { field: string; message: string }

export type FormValues = Record<string, string | number | boolean>;

export function defaultValues(form: FormDef): FormValues {
  const out: FormValues = {};
  for (const f of form.fields) {
    if (f.default !== undefined) out[f.name] = f.type === 'checkbox' ? f.default === 'true' : f.default;
  }
  return out;
}

export function validateField(field: FormField, value: unknown): string | null {
  // A required checkbox must be ticked: `false` is as empty as a blank text box.
  const empty = value === undefined || value === null || value === '' || (field.type === 'checkbox' && value === false);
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
    try { re = new RegExp(field.pattern); } catch { return `${field.label ?? field.name} has an invalid validation pattern`; }
    if (!re.test(String(value))) return `${field.label ?? field.name} does not match ${field.pattern}`;
  }
  return null;
}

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
    // A cleared number box is empty, not zero (Number('') is 0); a default, if any, still applies.
    if (f.type === 'number' && v === '') continue;
    if (f.type === 'number') record[f.name] = Number(v);
    else if (f.type === 'checkbox') record[f.name] = Boolean(v);
    else record[f.name] = v;
  }
  return record;
}
