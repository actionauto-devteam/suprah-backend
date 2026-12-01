/** What still stops a deal from being submitted (pure — unit tested). */
import { isCashDeal, requiredDocsFor } from './constants';

export function submitProblems(d: any, requireDocs: boolean): string[] {
  const missing: string[] = [];
  if (!d.customer?.firstName || !d.customer?.lastName) missing.push('Customer name');
  if (!d.customer?.phone && !d.customer?.email) missing.push('Customer phone or email');
  if (!d.vehicle?.vin && !(d.vehicle?.year && d.vehicle?.make && d.vehicle?.model)) missing.push('Vehicle (VIN or year/make/model)');
  if (!(d.fourSquare?.salePrice > 0) && !(d.vehicle?.price > 0)) missing.push('Sale price');
  if (isCashDeal(d)) {
    // Cash: no credit app, no lender — just who is paying and how.
    if (!d.fourSquare?.downPaymentMethod) missing.push('Payment method (cash, check, card…)');
  } else {
    if (!(d.creditApp?.grossMonthlyIncome > 0)) missing.push('Gross monthly income');
    if (!d.creditApp?.consent?.granted) missing.push('Credit authorization');
  }
  if (requireDocs) {
    const kinds = new Set((d.documents || []).map((x: any) => x.kind));
    for (const k of requiredDocsFor(d)) if (!kinds.has(k)) missing.push(`Document: ${k.replace(/_/g, ' ')}`);
  }
  return missing;
}
