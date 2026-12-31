/**
 * Read-only audit of appointment documents that share a visit identity
 * (same lead or customer, same start minute). This script only reads.
 * It does not update, delete, or index anything.
 *
 *   npx ts-node --transpile-only src/scripts/report-duplicate-appointments.ts
 */
import '../config/productionDbGuard';
import mongoose from 'mongoose';
import dotenv from 'dotenv';
import path from 'path';

dotenv.config({ path: path.join(__dirname, '../../.env.local'), override: true });
dotenv.config({ path: path.join(__dirname, '../../.env') });

import Appointment from '../models/Appointment.model';
import { APPOINTMENT_COUNT_FIELDS, groupDuplicateAppointments } from '../services/appointmentDedup';
import { currentPayPeriodBounds } from '../services/appointmentPeriod';

function safeError(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  if (/mongodb(\+srv)?:\/\//i.test(message)) return 'Database connection failed';
  return message;
}

async function report() {
  if (!process.env.MONGODB_URI) {
    console.error('MONGODB_URI is not set. This script only reads appointments.');
    process.exit(1);
  }
  await mongoose.connect(process.env.MONGODB_URI);
  const bounds = currentPayPeriodBounds();
  const orgId = process.env.ORG_ID;
  const filter: Record<string, unknown> = {
    startTime: { $gte: bounds.periodStart, $lt: bounds.periodEnd },
    entryType: { $nin: ['event', 'task', 'reminder'] },
  };
  if (orgId) filter.organizationId = orgId;

  const rows = await Appointment.find(filter).select(APPOINTMENT_COUNT_FIELDS).lean();
  const groups = groupDuplicateAppointments(rows as any[]);
  console.log(JSON.stringify({
    readOnly: true,
    dryRun: true,
    periodStart: bounds.periodStart.toISOString(),
    periodEnd: bounds.periodEnd.toISOString(),
    scanned: rows.length,
    duplicateGroups: groups.length,
    extraDocuments: groups.reduce((sum, group) => sum + group.count - 1, 0),
    groups: groups.map((group) => ({ key: group.key, count: group.count, ids: group.ids })),
  }, null, 2));
  await mongoose.disconnect();
}

report().catch(async (err) => {
  console.error(safeError(err));
  try { await mongoose.disconnect(); } catch { /* already closed */ }
  process.exit(1);
});
