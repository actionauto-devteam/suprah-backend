/**
 * Report every open Deal Desk deal and whether it is linked to a CRM lead.
 *
 * Default is dry-run (prints matches and totals, writes nothing).
 * Writing requires --apply. Do not run --apply against production from this change set.
 *
 *   npx ts-node --transpile-only scripts/dealDesk/backfill-crm-lead-links.ts
 *   npx ts-node --transpile-only scripts/dealDesk/backfill-crm-lead-links.ts --dry-run
 *   npx ts-node --transpile-only scripts/dealDesk/backfill-crm-lead-links.ts --apply
 */
import '../../src/config/productionDbGuard';
import mongoose from 'mongoose';
import dotenv from 'dotenv';
import path from 'path';

dotenv.config({ path: path.join(__dirname, '../../.env.local'), override: true });
dotenv.config({ path: path.join(__dirname, '../../.env') });

import DealDeskDeal from '../../src/models/DealDeskDeal.model';
import {
  ensureDealLinkedToCrmLead,
  findLeadCandidatesForContact,
  matchedByOf,
  pickUniqueLeadMatch,
} from '../../src/services/dealDesk/crmLeadLink';

const args = process.argv.slice(2);
const apply = args.includes('--apply');
const dryRun = !apply || args.includes('--dry-run');

type Bucket = 'already_linked' | 'matched' | 'no_lead' | 'ambiguous' | 'conflict' | 'no_contact';

function line(deal: any, bucket: Bucket, extra = ''): string {
  return [
    `deal=${deal._id}`,
    `number=${deal.dealNumber ?? ''}`,
    `stage=${deal.stage ?? ''}`,
    `source=${deal.source ?? ''}`,
    `bucket=${bucket}`,
    extra,
  ].filter(Boolean).join(' ');
}

async function main() {
  if (apply && args.includes('--dry-run')) {
    throw new Error('Use either --dry-run or --apply, not both.');
  }
  mongoose.set('autoIndex', false);
  mongoose.set('autoCreate', false);
  await mongoose.connect(process.env.MONGODB_URI as string, apply ? {} : { readPreference: 'secondaryPreferred' });

  const deals: any[] = await DealDeskDeal.find({
    stage: { $nin: ['funded', 'cancelled'] },
    'dead.at': null,
  })
    .select('_id organizationId dealNumber stage source customer.phone customer.email customer.leadId')
    .lean();

  const counts: Record<Bucket, number> = {
    already_linked: 0,
    matched: 0,
    no_lead: 0,
    ambiguous: 0,
    conflict: 0,
    no_contact: 0,
  };

  for (const deal of deals) {
    const existing = deal.customer?.leadId ? String(deal.customer.leadId) : '';
    if (existing) {
      counts.already_linked += 1;
      console.log(line(deal, 'already_linked', `lead=${existing}`));
      continue;
    }

    const contact = { phone: deal.customer?.phone, email: deal.customer?.email };
    const candidates = await findLeadCandidatesForContact(deal.organizationId, contact);
    const picked = pickUniqueLeadMatch(contact, candidates);
    if (picked.reason === 'matched' && picked.lead) {
      counts.matched += 1;
      const leadId = String(picked.lead._id);
      console.log(line(deal, 'matched', `lead=${leadId} matchedBy=${matchedByOf(contact, picked.lead)}`));
      if (apply && !dryRun) await ensureDealLinkedToCrmLead(deal);
      continue;
    }
    const bucket: Bucket = picked.reason === 'ambiguous' || picked.reason === 'conflict' || picked.reason === 'no_contact'
      ? picked.reason
      : 'no_lead';
    counts[bucket] += 1;
    console.log(line(deal, bucket));
  }

  console.log(
    [
      `${apply && !dryRun ? 'Updated' : 'Dry run'}: ${deals.length} open deal(s)`,
      `already_linked=${counts.already_linked}`,
      `matched=${counts.matched}`,
      `no_lead=${counts.no_lead}`,
      `ambiguous=${counts.ambiguous}`,
      `conflict=${counts.conflict}`,
      `no_contact=${counts.no_contact}`,
    ].join(' '),
  );
  await mongoose.disconnect();
}

main().catch(async (err) => {
  console.error(err);
  try { await mongoose.disconnect(); } catch { /* ignore */ }
  process.exit(1);
});
