import mongoose from 'mongoose';
import CrmUser from '../../models/CrmUser.model';
import User from '../../models/User.model';
import DealersCloudClosedDeal from '../../models/DealersCloudClosedDeal.model';
import DealersCloudDealsSyncLock from '../../models/DealersCloudDealsSyncLock.model';
import DealersCloudDealsSyncRun from '../../models/DealersCloudDealsSyncRun.model';
import DealersCloudEmployee from '../../models/DealersCloudEmployee.model';
import { assertNoCustomerPii } from './pii';
import { computeEffectiveDeal } from './effective';
import type { OverlapLock } from './overlapLock';
import type {
  ClosedRetailDealView,
  DealersCloudDealsSyncMode,
  ParsedDealersCloudEmployee,
  StaffDirectoryPerson,
} from './types';

const LOCK_KEY = 'dealerscloud-closed-deals-sync';
const LOCK_TTL_MS = 50 * 60 * 1000;
const STAFF_ROLES = ['employee', 'admin', 'super_admin'];

export function createMongoOverlapLock(): OverlapLock {
  return {
    async acquire(owner: string) {
      const now = new Date();
      await DealersCloudDealsSyncLock.deleteMany({ key: LOCK_KEY, expiresAt: { $lte: now } });
      try {
        await DealersCloudDealsSyncLock.create({
          key: LOCK_KEY,
          owner,
          acquiredAt: now,
          expiresAt: new Date(now.getTime() + LOCK_TTL_MS),
        });
        return true;
      } catch (err: any) {
        if (err?.code === 11000) return false;
        throw err;
      }
    },
    async release(owner: string) {
      await DealersCloudDealsSyncLock.deleteOne({ key: LOCK_KEY, owner });
    },
    isHeld() {
      return false;
    },
  };
}

export async function loadStaffDirectory(organizationId: string): Promise<StaffDirectoryPerson[]> {
  const orgObjectId = new mongoose.Types.ObjectId(organizationId);
  const [users, crmUsers] = await Promise.all([
    User.find({ organizationId: orgObjectId, role: { $in: STAFF_ROLES } })
      .select('name personalInfo.jobTitle personalInfo.department')
      .lean(),
    CrmUser.find({ organizationId: orgObjectId })
      .select('fullName department')
      .lean(),
  ]);
  const people: StaffDirectoryPerson[] = [];
  for (const user of users as any[]) {
    people.push({
      userId: String(user._id),
      crmUserId: null,
      name: String(user.name || '').trim(),
      department: String(user.personalInfo?.department || '').trim() || null,
      title: String(user.personalInfo?.jobTitle || '').trim() || null,
    });
  }
  for (const crm of crmUsers as any[]) {
    people.push({
      userId: null,
      crmUserId: String(crm._id),
      name: String(crm.fullName || '').trim(),
      department: String(crm.department || '').trim() || null,
      title: null,
    });
  }
  return people.filter((person) => person.name);
}

export async function upsertClosedDeals(
  organizationId: string,
  deals: ClosedRetailDealView[],
): Promise<{ upserted: number; errors: string[] }> {
  const orgObjectId = new mongoose.Types.ObjectId(organizationId);
  const syncedAt = new Date();
  let upserted = 0;
  const errors: string[] = [];
  for (const deal of deals) {
    try {
      const doc = {
        organizationId: orgObjectId,
        dealId: deal.dealId,
        storeCode: deal.storeCode,
        soldAtId: deal.soldAtId,
        dealDate: deal.dealDate,
        dealDateText: deal.dealDateText,
        vehicleId: deal.vehicleId,
        vin: deal.vin,
        stockNumber: deal.stockNumber,
        modelYear: deal.modelYear,
        make: deal.make,
        vehicleModel: deal.model,
        mileage: deal.mileage,
        salePrice: deal.salePrice,
        saleTotal: deal.saleTotal,
        balanceDue: deal.balanceDue,
        typeOfDeal: deal.typeOfDeal,
        dealTypeText: deal.dealTypeText,
        dealStatusId: deal.dealStatusId,
        dealStatusText: deal.dealStatusText,
        sellerName: deal.sellerName,
        secondSellerName: deal.secondSellerName,
        signerName: deal.signerName,
        buyerName: deal.buyerName,
        coBuyerName: deal.coBuyerName,
        sellerMatch: deal.sellerMatch,
        secondSellerMatch: deal.secondSellerMatch,
        signerMatch: deal.signerMatch,
        lienHolderName: deal.lienHolderName,
        leadSourceName: deal.leadSourceName,
        paymentModeText: deal.paymentModeText,
        bankName: deal.bankName,
        lastFundedDateAddText: deal.lastFundedDateAddText,
        totalCostPlusPackFee: deal.totalCostPlusPackFee,
        vgp: deal.vgp,
        netPl: deal.netPl,
        commissionPaid: deal.commissionPaid,
        amountFinanced: deal.amountFinanced,
        ...(deal.profitFetchedAt ? { backendProfit: deal.backendProfit ?? null, profitFetchedAt: deal.profitFetchedAt } : {}),
        backendGross: deal.backendGross ?? null,
        ...(deal.productProfit != null ? { productProfit: deal.productProfit } : {}),
        ...(deal.financeReserve != null ? { financeReserve: deal.financeReserve } : {}),
        reserve: deal.reserve ?? null,
        amPrice: deal.amPrice ?? null,
        vscPrice: deal.vscPrice ?? null,
        vtrPrice: deal.vtrPrice ?? null,
        vgp2: deal.vgp2 ?? null,
        syncedAt,
      };
      assertNoCustomerPii(doc);
      const existing = await DealersCloudClosedDeal.findOne({ organizationId: orgObjectId, dealId: deal.dealId }).lean();
      const computed = computeEffectiveDeal({
        ...doc,
        manualOverride: existing?.manualOverride || null,
        sellerMatch: deal.sellerMatch,
        signerMatch: deal.signerMatch,
      });
      await DealersCloudClosedDeal.updateOne(
        { organizationId: orgObjectId, dealId: deal.dealId },
        {
          $set: {
            ...doc,
            ...computed.effective,
            missingFields: computed.missingFields,
            hasManualOverride: computed.hasManualOverride,
            anomalies: computed.anomalies,
          },
          $setOnInsert: {
            manualOverride: null,
            overrideHistory: [],
          },
        },
        { upsert: true },
      );
      upserted += 1;
    } catch (err) {
      errors.push(`deal ${deal.dealId}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return { upserted, errors };
}

export async function upsertEmployees(
  organizationId: string,
  employees: ParsedDealersCloudEmployee[],
): Promise<{ upserted: number; errors: string[] }> {
  const orgObjectId = new mongoose.Types.ObjectId(organizationId);
  const syncedAt = new Date();
  let upserted = 0;
  const errors: string[] = [];
  for (const employee of employees) {
    try {
      const doc = {
        organizationId: orgObjectId,
        businessId: employee.businessId,
        name: employee.name,
        designation: employee.designation,
        roles: employee.roles,
        isSalesRep: employee.isSalesRep,
        isFinanceRep: employee.isFinanceRep,
        syncedAt,
      };
      assertNoCustomerPii(doc);
      await DealersCloudEmployee.updateOne(
        { organizationId: orgObjectId, businessId: employee.businessId },
        { $set: doc },
        { upsert: true },
      );
      upserted += 1;
    } catch (err) {
      errors.push(`employee ${employee.businessId}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return { upserted, errors };
}

export async function persistSyncRun(input: {
  organizationId: string;
  mode: DealersCloudDealsSyncMode;
  status: 'completed' | 'failed' | 'skipped_overlap';
  startedAt: Date;
  counts: Record<string, number>;
  warnings: string[];
  errors: string[];
  notes: string[];
}): Promise<void> {
  await DealersCloudDealsSyncRun.create({
    ...input,
    runErrors: input.errors,
    finishedAt: new Date(),
  });
}
