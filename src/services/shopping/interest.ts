import { ShoppingInterest } from '../../models/ShoppingInterest.model';
import leadService from '../lead.service';
import { ApiError } from '../../utils/ApiError';
import logger from '../../utils/logger';

export async function expressShoppingInterest(input: {
  organizationId: string;
  user: { _id: unknown; name?: string; email?: string; personalInfo?: { phone?: string } };
  vehicle: any;
  comments?: string;
  estimate: {
    paymentDifference: number | null;
    estimatedNewPayment: number | null;
    currentMonthlyPayment: number | null;
    termMonths: number | null;
    assumedAprPercent: number | null;
    payoffEstimated: boolean;
    paymentEstimated: boolean;
    valuationSource: string | null;
    valuationGrade: number | null;
    valuationAsOf: Date | null;
    mileageConfirmed: number | null;
  };
  ownedVehicleId: string | null;
}) {
  const difference =
    input.estimate.paymentDifference == null
      ? 'estimate not ready'
      : `${input.estimate.paymentDifference >= 0 ? '+' : '-'}$${Math.abs(Math.round(input.estimate.paymentDifference))}/mo`;
  const context = [
    'Payment-difference shopping interest. Estimate pending inspection.',
    `Payment difference: ${difference}.`,
    input.comments?.trim() || '',
  ]
    .filter(Boolean)
    .join(' ');

  let leadSubmitted = false;
  let leadError: string | null = null;
  try {
    await leadService.processInquiry({
      organizationId: input.organizationId,
      customerId: String(input.user._id),
      vehicleId: String(input.vehicle._id),
      comments: context,
      customerName: {
        first: input.user.name?.split(' ')[0] || 'Customer',
        last: input.user.name?.split(' ').slice(1).join(' ') || '',
      },
      customerEmail: input.user.email || '',
      customerPhone: input.user.personalInfo?.phone || '',
    });
    leadSubmitted = true;
  } catch (error) {
    leadError = error instanceof ApiError ? error.message : 'Lead intake was not available.';
    logger.warn({ organizationId: input.organizationId, reason: leadError }, '[Shopping] Interest lead submit failed');
  }

  const saved = await ShoppingInterest.create({
    organizationId: input.organizationId,
    userId: input.user._id,
    vehicleId: input.vehicle._id,
    ownedVehicleId: input.ownedVehicleId,
    comments: input.comments?.trim().slice(0, 2000) || '',
    estimate: {
      ...input.estimate,
      valuationAsOf: input.estimate.valuationAsOf,
    },
    leadSubmitted,
    leadError,
  });

  return {
    id: String(saved._id),
    leadSubmitted,
    leadError,
    message: leadSubmitted
      ? 'Interest sent. The dealership can see the payment-difference estimate with this request.'
      : 'Interest saved for the dealership. The usual inquiry inbox could not take this request, so staff will see it on the shopping interest list.',
  };
}

export async function listShoppingInterests(organizationId: string) {
  const rows = await ShoppingInterest.find({ organizationId }).sort({ createdAt: -1 }).limit(100).lean();
  return rows.map((row) => ({
    id: String(row._id),
    userId: String(row.userId),
    vehicleId: String(row.vehicleId),
    comments: row.comments,
    paymentDifference: row.estimate?.paymentDifference ?? null,
    currentMonthlyPayment: row.estimate?.currentMonthlyPayment ?? null,
    estimatedNewPayment: row.estimate?.estimatedNewPayment ?? null,
    termMonths: row.estimate?.termMonths ?? null,
    payoffEstimated: Boolean(row.estimate?.payoffEstimated),
    paymentEstimated: Boolean(row.estimate?.paymentEstimated),
    valuationSource: row.estimate?.valuationSource ?? null,
    valuationGrade: row.estimate?.valuationGrade ?? null,
    mileageConfirmed: row.estimate?.mileageConfirmed ?? null,
    leadSubmitted: row.leadSubmitted,
    createdAt: row.createdAt,
  }));
}
