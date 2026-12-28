import { SAVE_SELECTOR_KEYS, SEARCH_SUBMIT_SELECTOR_KEYS, SELECTORS, selectorSpec } from './selectors';
import type { ClickPurpose, FillPlan, FutureLiveSaveApproval } from './types';

export class DryRunSafetyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DryRunSafetyError';
  }
}

const WRITE_WORD = /\b(save|submit|create|update|delete|btnSave)\b/i;

export const LIVE_SAVE_DISABLED_MESSAGE =
  'Live DealersCloud save is disabled. This worker is dry-run only and never writes a deal or customer record.';

export function isSearchSubmitSelector(selector: string): boolean {
  return SEARCH_SUBMIT_SELECTOR_KEYS.some((key) => SELECTORS[key].fallbacks.includes(selector));
}

export function isSaveSelector(selector: string): boolean {
  if (SAVE_SELECTOR_KEYS.some((key) => SELECTORS[key].fallbacks.includes(selector))) return true;
  if (isSearchSubmitSelector(selector)) return false;
  return WRITE_WORD.test(selector);
}

export function assertDryRunClick(selector: string, purpose: ClickPurpose): void {
  if (purpose === 'login') return;
  if (purpose === 'search_customer' || purpose === 'search_vehicle') {
    if (isSaveSelector(selector) && !isSearchSubmitSelector(selector)) {
      throw new DryRunSafetyError(`Dry-run refused a save/submit click: ${selector}`);
    }
    return;
  }
  if (isSaveSelector(selector) || WRITE_WORD.test(selector)) {
    throw new DryRunSafetyError(`Dry-run refused a save/submit/create/update/delete click: ${selector}`);
  }
}

export function plannedClickSelectors(plan: FillPlan): string[] {
  const clicks: string[] = [];
  for (const field of plan.fields) {
    if (field.kind !== 'open_modal' && field.kind !== 'close_modal' && field.kind !== 'search') continue;
    const spec = selectorSpec(field.selectorKey);
    if (spec) clicks.push(...spec.fallbacks);
  }
  return clicks;
}

export function assertPlanNeverTargetsSave(plan: FillPlan): void {
  if (plan.neverSave !== true || plan.mode !== 'dry-run' || plan.saveAction.planned !== false) {
    throw new DryRunSafetyError('Fill plan is not a dry-run plan.');
  }
  for (const field of plan.fields) {
    if (SAVE_SELECTOR_KEYS.includes(field.selectorKey as (typeof SAVE_SELECTOR_KEYS)[number])) {
      throw new DryRunSafetyError(`Fill plan targeted a save selector: ${field.selectorKey}`);
    }
    if (field.kind === 'search') {
      if (field.selectorKey !== 'searchCustomerSubmit' && field.selectorKey !== 'searchVehicleSubmit') {
        throw new DryRunSafetyError(`Unexpected search selector ${field.selectorKey}`);
      }
      continue;
    }
    const spec = selectorSpec(field.selectorKey);
    if (!spec) continue;
    for (const selector of spec.fallbacks) {
      if (field.kind === 'open_modal' || field.kind === 'close_modal') {
        assertDryRunClick(selector, field.kind === 'open_modal' ? 'open_modal' : 'close_modal');
      }
    }
  }
}

export function assertReadOnlySuprahRequest(method: string, url: string): void {
  const verb = method.trim().toUpperCase();
  if (verb !== 'GET') {
    throw new DryRunSafetyError(`Dry-run worker refused ${verb} ${url}. Only GET is allowed.`);
  }
  if (/\/dc-handoff\/?$/i.test(url) && verb !== 'GET') {
    throw new DryRunSafetyError('Dry-run worker refused PATCH .../dc-handoff.');
  }
}

export function refusePatchEntered(status: unknown): never {
  throw new DryRunSafetyError(
    `Dry-run worker refused PATCH dc-handoff status=${String(status)}. entered/failed updates are disabled.`,
  );
}

export function assertLiveSaveDisabled(approval?: FutureLiveSaveApproval | null): never {
  void approval;
  throw new DryRunSafetyError(LIVE_SAVE_DISABLED_MESSAGE);
}

export function rejectLiveFlag(live: boolean): void {
  if (live) assertLiveSaveDisabled();
}
