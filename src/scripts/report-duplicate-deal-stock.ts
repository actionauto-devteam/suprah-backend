/**
 * Read-only list of open Deal Desk deals that share a stock number.
 *
 * An open deal is any deal that is not funded, cancelled, or dead.
 * Stock numbers match case-insensitively, after trimming. Blank stocks are ignored.
 * This script only reads. It does not update deals, indexes, or anything else.
 *
 *   npx ts-node --transpile-only src/scripts/report-duplicate-deal-stock.ts
 */
import '../config/productionDbGuard';
import mongoose from 'mongoose';
import dotenv from 'dotenv';
import path from 'path';

dotenv.config({ path: path.join(__dirname, '../../.env.local'), override: true });
dotenv.config({ path: path.join(__dirname, '../../.env') });

import DealDeskDeal from '../models/DealDeskDeal.model';
import { groupOpenDuplicateStock, openStockReportFilter } from '../services/dealDesk/duplicateStock';

function safeError(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  if (/mongodb(\+srv)?:\/\//i.test(message)) return 'Database connection failed';
  return message;
}

async function report() {
  if (!process.env.MONGODB_URI) {
    console.error('MONGODB_URI is not set. This script only reads deals.');
    process.exit(1);
  }
  await mongoose.connect(process.env.MONGODB_URI);
  const rows = await DealDeskDeal.find(openStockReportFilter() as Record<string, unknown>)
    .select('organizationId dealNumber stage customer.firstName customer.lastName salesperson.name vehicle.stockNumber')
    .lean();
  const groups = groupOpenDuplicateStock(rows);
  console.log(JSON.stringify({
    readOnly: true,
    groupCount: groups.length,
    groups: groups.map((group) => ({
      organizationId: group.organizationId,
      stockNumber: group.stockNumber,
      deals: group.deals,
    })),
  }, null, 2));
  await mongoose.disconnect();
}

report().catch((err) => {
  console.error(safeError(err));
  process.exit(1);
});
