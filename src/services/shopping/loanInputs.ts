import mongoose from 'mongoose';
import DealDeskDeal from '../../models/DealDeskDeal.model';
import GarageTransfer from '../../models/GarageTransfer.model';
import { monthsBetween, remainingAmortizedBalance } from './calc';

export interface ResolvedLoanInputs {
  currentMonthlyPayment: number;
  payoffAmount: number;
  paidOff: boolean;
  source: 'customer' | 'deal_record' | 'amortized_estimate';
  paymentEstimated: boolean;
  payoffEstimated: boolean;
}

function orgFilter(organizationId: string) {
  if (mongoose.isValidObjectId(organizationId)) {
    return { $in: [organizationId, new mongoose.Types.ObjectId(organizationId)] };
  }
  return organizationId;
}

/**
 * Pull payment and payoff only when a staff garage transfer ties this app
 * user to the VIN. Email or phone matches are never used.
 */
export async function resolveLinkedDealLoanInputs(input: {
  organizationId: string;
  userId: string;
  ownedVehicleId: string;
  vin: string;
  now?: Date;
}): Promise<ResolvedLoanInputs | null> {
  const transfer = await GarageTransfer.findOne({
    organizationId: orgFilter(input.organizationId),
    customerId: input.userId,
    ownedVehicleId: input.ownedVehicleId,
    vin: String(input.vin || '').trim().toUpperCase(),
  }).lean();
  if (!transfer) return null;

  const deal = await DealDeskDeal.findOne({
    organizationId: orgFilter(input.organizationId),
    'vehicle.vin': String(input.vin || '').trim().toUpperCase(),
    stage: { $in: ['signed', 'funded'] },
  })
    .sort({ stageEnteredAt: -1 })
    .lean();
  if (!deal) return null;

  const purchaseType = deal.fourSquare?.purchaseType;
  if (purchaseType === 'cash') {
    return {
      currentMonthlyPayment: 0,
      payoffAmount: 0,
      paidOff: true,
      source: 'deal_record',
      paymentEstimated: false,
      payoffEstimated: false,
    };
  }

  const monthlyPayment = Number(deal.fourSquare?.monthlyPayment ?? deal.analysis?.estPayment);
  const amountFinanced = Number(deal.analysis?.amountFinanced);
  const apr = Number(deal.fourSquare?.rate ?? deal.analysis?.estRate);
  const term = Number(deal.fourSquare?.term ?? deal.analysis?.estTerm);
  const startedAt = deal.stageEnteredAt ? new Date(deal.stageEnteredAt) : null;
  const now = input.now ?? new Date();

  const hasPayment = Number.isFinite(monthlyPayment) && monthlyPayment >= 0;
  const canAmortize =
    Number.isFinite(amountFinanced) &&
    amountFinanced >= 0 &&
    Number.isFinite(apr) &&
    Number.isFinite(term) &&
    term > 0 &&
    startedAt &&
    !Number.isNaN(startedAt.getTime());

  if (!hasPayment && !canAmortize) return null;

  const paymentsMade = startedAt ? monthsBetween(startedAt, now) : 0;
  const payoffAmount = canAmortize
    ? remainingAmortizedBalance(amountFinanced, apr, term, paymentsMade)
    : null;

  if (!hasPayment || payoffAmount == null) return null;

  return {
    currentMonthlyPayment: monthlyPayment,
    payoffAmount,
    paidOff: payoffAmount <= 0,
    source: 'amortized_estimate',
    paymentEstimated: false,
    payoffEstimated: true,
  };
}
