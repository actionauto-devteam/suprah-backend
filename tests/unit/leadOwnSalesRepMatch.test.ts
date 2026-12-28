import mongoose from 'mongoose';
import {
  leadOwnSalesRepCondition,
  leadPersonMatchCondition,
  leadSalesRepFilterCondition,
  leadStoredPersonCondition,
  leadUnassignedSalesRepCondition,
} from '../../src/utils/leadAssignees';
import { plainSalesRepLeadCondition } from '../../src/utils/leadRepAccess';

const me = new mongoose.Types.ObjectId().toHexString();
const other = new mongoose.Types.ObjectId().toHexString();
const now = new Date('2026-12-22T18:00:00.000Z');

const matchesExpr = (doc: Record<string, unknown>, condition: any): boolean => {
  if (!condition) return false;
  if (condition.$or) return condition.$or.some((clause: any) => matchesExpr(doc, clause));
  if (condition.$and) return condition.$and.every((clause: any) => matchesExpr(doc, clause));
  if (condition.$expr) return evalExpr(doc, condition.$expr);
  return Object.entries(condition).every(([key, expected]) => {
    if (key.startsWith('$')) return false;
    const actual = key.split('.').reduce((value: any, part) => (value == null ? value : value[part]), doc);
    if (expected && typeof expected === 'object' && !Array.isArray(expected) && !(expected instanceof Date) && !(expected instanceof mongoose.Types.ObjectId)) {
      if ('$in' in (expected as any)) return (expected as any).$in.map(String).includes(String(actual ?? ''));
      if ('$nin' in (expected as any)) return !(expected as any).$nin.map(String).includes(String(actual ?? ''));
      if ('$lte' in (expected as any)) return actual != null && new Date(actual as any).getTime() <= new Date((expected as any).$lte).getTime();
      if ('$eq' in (expected as any)) return String(actual) === String((expected as any).$eq);
      if ('$ne' in (expected as any)) return String(actual ?? '') !== String((expected as any).$ne ?? '');
    }
    if (expected === null) return actual == null;
    return String(actual ?? '') === String(expected ?? '');
  });
};

function evalExpr(doc: any, expr: any): any {
  if (expr == null || typeof expr !== 'object') {
    if (typeof expr === 'string' && expr.startsWith('$') && !expr.startsWith('$$')) {
      return expr.slice(1).split('.').reduce((value: any, part: string) => (value == null ? value : value[part]), doc);
    }
    return expr;
  }
  if (Array.isArray(expr)) return expr.map((item) => evalExpr(doc, item));
  if (expr.$convert) {
    const raw = evalExpr(doc, expr.$convert.input);
    if (raw == null) return expr.$convert.onNull ?? '';
    try {
      return String(raw);
    } catch {
      return expr.$convert.onError ?? '';
    }
  }
  if (expr.$toString) return String(evalExpr(doc, expr.$toString) ?? '');
  if (expr.$toLower) return String(evalExpr(doc, expr.$toLower) ?? '').toLowerCase();
  if (expr.$trim) return String(evalExpr(doc, expr.$trim.input) ?? '').trim();
  if (expr.$ifNull) {
    const value = evalExpr(doc, expr.$ifNull[0]);
    return value == null ? evalExpr(doc, expr.$ifNull[1]) : value;
  }
  if (expr.$in) {
    const [needle, haystack] = expr.$in.map((item: any) => evalExpr(doc, item));
    return (haystack || []).map(String).includes(String(needle ?? ''));
  }
  if (expr.$eq) {
    const [left, right] = expr.$eq.map((item: any) => evalExpr(doc, item));
    return String(left ?? '') === String(right ?? '');
  }
  if (expr.$or) return expr.$or.some((item: any) => evalExpr(doc, item));
  if (expr.$anyElementTrue) return (evalExpr(doc, expr.$anyElementTrue) || []).some(Boolean);
  if (expr.$map) {
    const input = evalExpr(doc, expr.$map.input) || [];
    return input.map((item: any) => evalExpr({ ...doc, [`$${expr.$map.as}`]: item, helper: item }, rewriteVars(expr.$map.in, expr.$map.as)));
  }
  return expr;
}

function rewriteVars(expr: any, asName: string): any {
  if (typeof expr === 'string' && expr.startsWith(`$$${asName}.`)) return `$helper.${expr.slice(asName.length + 3)}`;
  if (Array.isArray(expr)) return expr.map((item) => rewriteVars(item, asName));
  if (expr && typeof expr === 'object') {
    return Object.fromEntries(Object.entries(expr).map(([key, value]) => [key, rewriteVars(value, asName)]));
  }
  return expr;
}

describe('own sales rep matching', () => {
  const identity = { ids: [me], names: ['Randall Gorham', 'randall@example.com'] };

  it('matches assignedTo saved as an ObjectId, a hex string, a name, or an email', () => {
    const condition = leadStoredPersonCondition('assignedTo', identity);
    expect(matchesExpr({ assignedTo: new mongoose.Types.ObjectId(me) }, condition)).toBe(true);
    expect(matchesExpr({ assignedTo: me }, condition)).toBe(true);
    expect(matchesExpr({ assignedTo: 'Randall Gorham' }, condition)).toBe(true);
    expect(matchesExpr({ assignedTo: 'randall@example.com' }, condition)).toBe(true);
    expect(matchesExpr({ assignedTo: other }, condition)).toBe(false);
    expect(matchesExpr({ assignedTo: 'Keaton Pierce' }, condition)).toBe(false);
  });

  it('still treats a name-matched sales rep as the owner when an online rep is set', () => {
    const condition = plainSalesRepLeadCondition(me, now, null, identity);
    expect(matchesExpr({
      assignedTo: 'Randall Gorham',
      onlineRep: other,
      status: 'Contacted',
    }, condition)).toBe(true);
  });

  it('keeps an id-assigned lead visible when someone else is the online rep', () => {
    const condition = plainSalesRepLeadCondition(me, now, null, identity);
    expect(matchesExpr({
      assignedTo: new mongoose.Types.ObjectId(me),
      onlineRep: new mongoose.Types.ObjectId(other),
      status: 'Appointment',
    }, condition)).toBe(true);
  });

  it('matches a split-rep legacy name and ignores leftover helper reps', () => {
    const clauses = leadOwnSalesRepCondition(identity);
    const condition = { $or: clauses };
    expect(matchesExpr({ assignedTo: other, splitRep: { userId: other, name: 'Randall Gorham' } }, condition)).toBe(true);
    expect(matchesExpr({ assignedTo: other, helperReps: [{ userId: me, name: 'Randall Gorham' }] }, condition)).toBe(false);
  });

  it('does not treat another rep assigned lead as unassigned or mine', () => {
    const condition = plainSalesRepLeadCondition(me, now, null, identity);
    expect(matchesExpr({ assignedTo: other, status: 'Working', followUp: {} }, condition)).toBe(false);
    expect(matchesExpr({ assignedTo: null, status: 'New' }, leadUnassignedSalesRepCondition())).toBe(true);
    expect(matchesExpr({ assignedTo: '', status: 'New' }, leadUnassignedSalesRepCondition())).toBe(true);
    expect(JSON.stringify(leadUnassignedSalesRepCondition())).not.toContain('"assignedTo":""');
  });

  it('lets My Leads find a CRM-id or name assignment for the same person', () => {
    const condition = leadPersonMatchCondition(identity);
    expect(matchesExpr({ assignedTo: me, onlineRep: other }, condition)).toBe(true);
    expect(matchesExpr({ assignedTo: 'Randall Gorham' }, condition)).toBe(true);
    expect(matchesExpr({ assignedTo: other }, leadSalesRepFilterCondition(identity))).toBe(false);
  });
});
