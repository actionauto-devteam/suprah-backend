/**
 * Pure rules for the finance-office app handoff.
 * Staff must take an explicit action after a deal is signed. Nothing here
 * sends an invite, and nothing matches a buyer by a loose email or phone.
 */

export const HANDOFF_INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const HANDOFF_PURPOSE = 'finance_handoff';
export const MY_GARAGE_PATH = '/customer';

export type HandoffStatus = 'pending' | 'registered' | 'completed' | 'revoked' | 'expired';
export type HandoffDelivery = 'link' | 'email' | 'sms';

export type HandoffDealLike = {
  stage?: string | null;
  followUpFromStatus?: string | null;
  dead?: { at?: unknown } | null;
  customer?: { email?: string | null; phone?: string | null; firstName?: string | null; lastName?: string | null } | null;
  vehicle?: { vin?: string | null } | null;
  salesperson?: { id?: unknown } | null;
  salespersonId?: unknown;
  financeManager?: { id?: unknown } | null;
  reviewer?: { id?: unknown } | null;
  createdBy?: { id?: unknown } | null;
};

export type HandoffActorLike = {
  id: string;
  role: 'employee' | 'manager' | 'admin';
};

export type HandoffRolesLike = {
  isAdmin?: boolean;
  isManager?: boolean;
  isFm?: boolean;
};

const SOLD_STAGES = new Set(['signed', 'funded']);

export function normalizeEmail(value: unknown): string {
  return String(value ?? '').trim().toLowerCase();
}

export function normalizeVin(value: unknown): string {
  return String(value ?? '').trim().toUpperCase();
}

export function buyerEmailOf(deal: HandoffDealLike | null | undefined): string {
  return normalizeEmail(deal?.customer?.email);
}

export function buyerPhoneOf(deal: HandoffDealLike | null | undefined): string {
  return String(deal?.customer?.phone ?? '').trim();
}

export function buyerNameOf(deal: HandoffDealLike | null | undefined): string {
  return [deal?.customer?.firstName, deal?.customer?.lastName].filter(Boolean).join(' ').trim();
}

export function liveDealStage(deal: HandoffDealLike | null | undefined): string {
  const stage = String(deal?.stage || '');
  if (stage === 'follow_up' && deal?.followUpFromStatus) return String(deal.followUpFromStatus);
  return stage;
}

/** Signed or funded, including a Follow Up park that came from those stages. Dead deals are never eligible. */
export function dealEligibleForHandoff(deal: HandoffDealLike | null | undefined): boolean {
  if (!deal || deal.dead?.at) return false;
  return SOLD_STAGES.has(liveDealStage(deal));
}

export function dealHandoffBlockers(deal: HandoffDealLike | null | undefined): string[] {
  const blockers: string[] = [];
  if (!deal) return ['deal_not_found'];
  if (deal.dead?.at) blockers.push('deal_dead');
  else if (!dealEligibleForHandoff(deal)) blockers.push('deal_not_signed');
  if (!buyerEmailOf(deal)) blockers.push('buyer_email_required');
  if (!normalizeVin(deal.vehicle?.vin)) blockers.push('vehicle_vin_required');
  return blockers;
}

const personId = (value: unknown): string => {
  if (!value) return '';
  const raw = (value as { _id?: unknown; id?: unknown })._id ?? (value as { id?: unknown }).id ?? value;
  const id = String(raw || '');
  return id && id !== 'undefined' && id !== 'null' ? id : '';
};

/**
 * Conservative staff gate. CRM admins and managers, Deal Desk managers and
 * finance managers, and the salesperson or finance manager already on that
 * deal. Other employees cannot invite a buyer.
 */
export function canIssueHandoff(actor: HandoffActorLike, roles: HandoffRolesLike, deal: HandoffDealLike): boolean {
  if (roles.isAdmin || actor.role === 'admin') return true;
  if (roles.isManager || actor.role === 'manager') return true;
  if (roles.isFm) return true;
  const actorId = String(actor.id || '');
  if (!actorId) return false;
  return [deal.salesperson?.id, deal.salespersonId, deal.financeManager?.id].some((id) => personId(id) === actorId);
}

export function emailsMatch(a: unknown, b: unknown): boolean {
  const left = normalizeEmail(a);
  const right = normalizeEmail(b);
  return Boolean(left) && left === right;
}

export function maskEmail(email: unknown): string {
  const value = normalizeEmail(email);
  const at = value.indexOf('@');
  if (at < 1) return '';
  const name = value.slice(0, at);
  const domain = value.slice(at + 1);
  const visible = name.slice(0, 1);
  return `${visible}***@${domain}`;
}

export function inviteLinkFor(frontendUrl: string, shortCode: string): string {
  return `${String(frontendUrl || '').replace(/\/$/, '')}/join/${shortCode}`;
}

export function handoffExpired(expiresAt: Date | string | null | undefined, now = new Date()): boolean {
  if (!expiresAt) return true;
  const at = new Date(expiresAt).getTime();
  return Number.isNaN(at) || at <= now.getTime();
}

/** Fields that must never appear on a handoff payload. */
export const HANDOFF_FORBIDDEN_KEYS = [
  'apr',
  'payment',
  'monthlyPayment',
  'amountFinanced',
  'lender',
  'selectedLender',
  'creditApp',
  'ssn',
  'ssnEncrypted',
  'creditScore',
  'income',
  'grossMonthlyIncome',
  'bookValue',
  'payoff',
  'tradeIn',
] as const;

export function payloadLeaksFinancing(value: unknown): boolean {
  const seen = new Set<unknown>();
  const walk = (node: unknown): boolean => {
    if (!node || typeof node !== 'object') return false;
    if (seen.has(node)) return false;
    seen.add(node);
    if (Array.isArray(node)) return node.some(walk);
    for (const [key, child] of Object.entries(node as Record<string, unknown>)) {
      if ((HANDOFF_FORBIDDEN_KEYS as readonly string[]).includes(key)) return true;
      if (walk(child)) return true;
    }
    return false;
  };
  return walk(value);
}
