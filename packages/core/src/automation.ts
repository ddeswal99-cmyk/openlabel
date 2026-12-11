/**
 * Document automations. The pure actions (`set`, `require`) run anywhere; side-effecting
 * actions (`webhook`, `email`, `sql`, `log`) are executed by the server.
 */
import type { Automation, AutomationAction, AutomationEvent, LabelDocument } from './types.js';
import { conditionError, evaluateConditionSafe } from './expr.js';
import { interpolate } from './interpolate.js';

export class AutomationError extends Error {
  readonly statusCode = 422;
  constructor(message: string) { super(message); }
}

export const AUTOMATION_ACTIONS: { type: AutomationAction['type']; phase: AutomationEvent[]; description: string }[] = [
  { type: 'set', phase: ['beforePrint'], description: 'Set a record field from an expression (computed fields, defaults)' },
  { type: 'require', phase: ['beforePrint'], description: 'Block printing with a message unless a condition holds' },
  { type: 'log', phase: ['beforePrint', 'afterPrint', 'onError'], description: 'Write an audit-log entry' },
  { type: 'webhook', phase: ['afterPrint', 'onError'], description: 'POST/PUT a JSON event to an allow-listed URL' },
  { type: 'email', phase: ['afterPrint', 'onError'], description: 'Send an email (SMTP configured on the server)' },
  { type: 'sql', phase: ['afterPrint'], description: 'Run an INSERT/UPDATE with bound parameters on a named connection (write-back)' },
];

const rulesFor = (doc: LabelDocument, on: AutomationEvent): Automation[] => (doc.automations ?? []).filter((a) => a.on === on);

/** Run beforePrint rules for one record: returns the (possibly extended) record or throws. */
export function runBeforePrint(doc: LabelDocument, record: Record<string, unknown>, index = 0): Record<string, unknown> {
  let rec = { ...record };
  for (const rule of rulesFor(doc, 'beforePrint')) {
    const ctx = () => ({ record: { ...(doc.defaults ?? {}), ...rec }, defaults: doc.defaults, variables: doc.variables, index });
    if (rule.when) {
      // A malformed `when` on a rule carrying a `require` must fail closed, like a broken
      // require condition — otherwise a typo silently disables the guard.
      const badWhen = conditionError(rule.when, ctx());
      if (badWhen) {
        if (rule.actions.some((a) => a.type === 'require')) throw new AutomationError(`Invalid automation condition ${JSON.stringify(rule.when)}: ${badWhen}`);
        continue;
      }
      if (!evaluateConditionSafe(rule.when, ctx())) continue;
    }
    for (const action of rule.actions) {
      if (action.type === 'set') {
        if (typeof action.field !== 'string' || !action.field) throw new AutomationError("A 'set' action needs a field name");
        rec = { ...rec, [action.field]: interpolate(String(action.value ?? ''), ctx()) };
      } else if (action.type === 'require') {
        // A broken condition must not silently allow printing: fail closed with a clear message.
        const bad = conditionError(String(action.condition ?? ''), ctx());
        if (bad) throw new AutomationError(`Invalid 'require' condition ${JSON.stringify(action.condition)}: ${bad}`);
        if (!evaluateConditionSafe(String(action.condition ?? ''), ctx())) throw new AutomationError(interpolate(String(action.message ?? ''), ctx()));
      }
    }
  }
  return rec;
}

/** Side-effect actions of a phase that apply to this record. */
export function pendingActions(doc: LabelDocument, on: AutomationEvent, record: Record<string, unknown>, index = 0): AutomationAction[] {
  const out: AutomationAction[] = [];
  for (const rule of rulesFor(doc, on)) {
    const ctx = { record: { ...(doc.defaults ?? {}), ...record }, defaults: doc.defaults, variables: doc.variables, index };
    if (rule.when && !evaluateConditionSafe(rule.when, ctx)) continue;
    for (const a of rule.actions) if (a.type !== 'set' && a.type !== 'require') out.push(a);
  }
  return out;
}
