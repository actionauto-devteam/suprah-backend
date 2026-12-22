/**
 * One-time cleanup: move incomplete open deals back to needs_info.
 *
 * Default is --dry-run (prints matches, writes nothing). Writing requires --apply.
 * Do not run --apply against production from this change set.
 *
 *   npx ts-node --transpile-only scripts/dealDesk/requeue-incomplete.ts
 *   npx ts-node --transpile-only scripts/dealDesk/requeue-incomplete.ts --dry-run
 *   npx ts-node --transpile-only scripts/dealDesk/requeue-incomplete.ts --apply
 */
import '../../src/config/productionDbGuard';
import mongoose from 'mongoose';
import dotenv from 'dotenv';
import path from 'path';

dotenv.config({ path: path.join(__dirname, '../../.env.local'), override: true });
dotenv.config({ path: path.join(__dirname, '../../.env') });

import DealDeskDeal from '../../src/models/DealDeskDeal.model';
import { DealDeskEvent, DealDeskSettings } from '../../src/models/DealDeskSupport.model';
import Lead from '../../src/models/lead.model';
import { logEvent, transition } from '../../src/services/dealDesk/queue';
import { nudgeOwnerMissingInfo } from '../../src/services/dealDesk/completenessNudge';
import {
  dryRunLine,
  requeueDecision,
  resolveRequeueOwner,
  staffIdsFromSettings,
  REQUEUE_STAGES,
} from '../../src/services/dealDesk/requeueIncomplete';

const args = process.argv.slice(2);
const apply = args.includes('--apply');
const dryRun = !apply || args.includes('--dry-run');

async function main() {
  if (apply && args.includes('--dry-run')) {
    throw new Error('Use either --dry-run or --apply, not both.');
  }
  mongoose.set('autoIndex', false);
  mongoose.set('autoCreate', false);
  await mongoose.connect(process.env.MONGODB_URI as string, apply ? {} : { readPreference: 'secondaryPreferred' });

  const deals: any[] = await DealDeskDeal.find({
    stage: { $in: REQUEUE_STAGES },
    'dead.at': null,
  }).lean();

  const settingsByOrg = new Map<string, any>();
  let matched = 0;
  for (const deal of deals) {
    const orgId = String(deal.organizationId);
    if (!settingsByOrg.has(orgId)) {
      settingsByOrg.set(orgId, await DealDeskSettings.findOne({ organizationId: deal.organizationId }).lean());
    }
    const staffIds = staffIdsFromSettings(settingsByOrg.get(orgId));
    const events = await DealDeskEvent.find({ dealId: deal._id, createdAt: { $gte: new Date(Date.now() - 24 * 60 * 60 * 1000) } })
      .select('actorId createdAt')
      .lean();
    const decision = requeueDecision(deal, { staffIds, events });
    if (!decision.include) continue;
    matched += 1;

    const lead = deal.customer?.leadId
      ? await Lead.findById(deal.customer.leadId).select('assignedTo onlineRep').lean()
      : null;
    const owner = await resolveRequeueOwner(orgId, deal, lead as any);
    console.log(dryRunLine(deal, owner?.name || '', decision.missing));

    if (!apply || dryRun) continue;

    const live: any = await DealDeskDeal.findById(deal._id);
    if (!live) continue;
    if (owner && !live.salesperson?.id) {
      live.salesperson = { id: new mongoose.Types.ObjectId(owner.id), name: owner.name };
    }
    const note = decision.missing.map((item) => item.label).join(', ');
    const updated = await transition(live, 'needs_info', null, {
      force: true,
      set: {
        needsInfoNote: `Missing: ${note}`,
        ...(owner && !deal.salesperson?.id ? { salesperson: live.salesperson } : {}),
      },
      action: 'requeued_incomplete',
      meta: { missing: decision.missing.map((item) => item.code), from: deal.stage },
      systemMessage: `Moved back to Needs info. Missing: ${note}`,
    });
    if (updated) {
      await logEvent(updated, null, 'requeued_incomplete', { from: deal.stage, missing: decision.missing });
      await nudgeOwnerMissingInfo(updated);
    }
  }

  console.log(`${apply && !dryRun ? 'Updated' : 'Dry run'}: ${matched} incomplete deal(s).`);
  await mongoose.disconnect();
}

main().catch(async (err) => {
  console.error(err);
  try { await mongoose.disconnect(); } catch { /* ignore */ }
  process.exit(1);
});
