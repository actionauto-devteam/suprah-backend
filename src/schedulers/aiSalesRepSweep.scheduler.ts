import cron from 'node-cron';
import Lead from '../models/lead.model';
import Appointment from '../models/Appointment.model';
import DealDeskDeal from '../models/DealDeskDeal.model';
import Organization from '../models/Organization.model';
import { DEFAULT_SLA_MINUTES } from '../services/dealDesk/constants';
import { getSettings, slaFor } from '../services/dealDesk/access';
import { slaStatus } from '../services/dealDesk/queue';
import { isSalesRepEnvOn, resolveSalesRepSettings } from '../services/aiSalesRepSettings.service';
import { canSendAutomatedText, claimAutomatedOutreachLock, leadHasOpenDealDeskDeal } from '../services/aiSalesRepGate.service';
import { writeAiHandoff } from '../services/aiHandoffRouting.service';
import { addLeadNoteAndNotify } from '../utils/leadNote';
import { isWithinSendingHours } from '../utils/sendingWindow';
import { resolveAiAgentSettings, generateProactiveFollowUp, classifyAlexReplySafety } from '../services/aiAgent.service';
import { validateOutboundMessage } from '../utils/aiOutboundSafety';
import { sendStaffAttributedSms, resolveDealerName } from '../services/communication.service';
import { decideAiDelivery } from '../services/aiOperatingMode.service';
import { NURTURE_ELIGIBLE_STATUSES as ELIGIBLE_STATUSES } from '../constants/leadStatus';
import logger from '../utils/logger';

const CRON_SCHEDULE = process.env.AI_SALES_REP_SWEEP_CRON || '*/5 * * * *';
const FIRST_TOUCH_MS = 5 * 60 * 1000;
const AWAITING_REPLY_MS = 5 * 60 * 1000;
const UNTOUCHED_MS = 2 * 24 * 60 * 60 * 1000;
const MAX_FOLLOWUPS = parseInt(process.env.AI_LEAD_FOLLOWUP_MAX_ATTEMPTS || '3', 10);
const BATCH_LIMIT = 50;

export interface SalesRepSweepStats {
  scanned: number;
  firstTouchHandoffs: number;
  awaitingHandoffs: number;
  appointmentFollowUps: number;
  untouchedFollowUps: number;
  dealNudges: number;
  skipped: number;
  errors: number;
}

function emptyStats(): SalesRepSweepStats {
  return {
    scanned: 0,
    firstTouchHandoffs: 0,
    awaitingHandoffs: 0,
    appointmentFollowUps: 0,
    untouchedFollowUps: 0,
    dealNudges: 0,
    skipped: 0,
    errors: 0,
  };
}

async function activeOrgIds(): Promise<string[]> {
  const orgs = await Organization.find({ 'metadata.salesRep.enabled': true }).select('_id').lean();
  const ids: string[] = [];
  for (const org of orgs as any[]) {
    const settings = await resolveSalesRepSettings(org._id);
    if (settings.active) ids.push(String(org._id));
  }
  return ids;
}

async function handoffLead(lead: any, agentName: string, reason: string): Promise<void> {
  const customerName = [lead.firstName, lead.lastName].filter(Boolean).join(' ').trim() || 'A customer';
  await writeAiHandoff({
    organizationId: String(lead.organizationId),
    leadId: String(lead._id),
    channel: 'sms',
    reason,
    agentName,
    customerName,
    assignedTo: lead.assignedTo,
  });
}

async function sendProactiveFollowUp(lead: any, agentName: string, reason: string): Promise<boolean> {
  const gate = await canSendAutomatedText(lead, { proactive: true, organizationId: lead.organizationId, phone: lead.phone });
  if (!gate.ok) return false;
  const { holdAiForActiveRep } = await import('../services/repActiveHold.service');
  if (await holdAiForActiveRep({ organizationId: lead.organizationId, lead, channel: 'sms', customerWaiting: false })) return false;
  if (!(await claimAutomatedOutreachLock(lead._id, true))) return false;

  const delivery = await decideAiDelivery({
    organizationId: lead.organizationId,
    channel: 'sms',
    workflow: 'sms_followup',
    toPhone: lead.phone,
    leadId: lead._id,
  });
  if (delivery.action !== 'send') return false;

  const dealerName = await resolveDealerName(lead.organizationId);
  const generation = await generateProactiveFollowUp({
    agentName,
    dealerName,
    customerFirstName: lead.firstName,
    leadVehicleInterest: [lead.vehicle?.year, lead.vehicle?.make, lead.vehicle?.model].filter(Boolean).join(' '),
    transcript: [],
    channel: 'sms',
    followUpNumber: (lead.followUp?.aiFollowUpCount || 0) + 1,
    phone: lead.phone,
    automated: true,
    staffInstructions: reason,
  });
  if (!generation.text) return false;
  const deterministic = validateOutboundMessage(generation.text);
  const classifierVerdict = deterministic.ok ? await classifyAlexReplySafety(generation.text, lead.phone) : 'UNSAFE';
  if (!deterministic.ok || classifierVerdict !== 'SAFE') return false;

  const result = await sendStaffAttributedSms({
    orgId: lead.organizationId,
    toPhone: lead.phone,
    body: generation.text,
    leadId: lead._id,
    actor: { userId: 'ai-agent', name: agentName },
    aiWorkflow: 'sms_followup',
  });
  if (!result) return false;
  await Lead.updateOne(
    { _id: lead._id },
    { $inc: { 'followUp.aiFollowUpCount': 1 }, $set: { 'followUp.lastAutomatedOutreachAt': new Date() } },
    { timestamps: false },
  );
  return true;
}

export async function selectSalesRepSweepCandidates(now = new Date()) {
  const orgIds = await activeOrgIds();
  if (!orgIds.length) {
    return { firstTouch: [], awaiting: [], appointments: [], untouched: [], deals: [] };
  }

  const firstTouchBefore = new Date(now.getTime() - FIRST_TOUCH_MS);
  const awaitingBefore = new Date(now.getTime() - AWAITING_REPLY_MS);
  const untouchedBefore = new Date(now.getTime() - UNTOUCHED_MS);

  const [firstTouch, awaiting, appointments, untouched, deals] = await Promise.all([
    Lead.find({
      organizationId: { $in: orgIds },
      status: { $in: ELIGIBLE_STATUSES },
      createdAt: { $lte: firstTouchBefore },
      aiFirstReplyTriggeredAt: null,
      $or: [{ 'followUp.lastRepResponseAt': null }, { 'followUp.lastRepResponseAt': { $exists: false } }],
    })
      .select('organizationId firstName lastName phone email vehicle assignedTo followUp createdAt aiPausedAt')
      .limit(BATCH_LIMIT)
      .lean(),
    Lead.find({
      organizationId: { $in: orgIds },
      status: { $in: ELIGIBLE_STATUSES },
      'followUp.awaitingReplySince': { $lte: awaitingBefore },
    })
      .select('organizationId firstName lastName phone email vehicle assignedTo followUp createdAt aiPausedAt')
      .limit(BATCH_LIMIT)
      .lean(),
    Appointment.find({
      organizationId: { $in: orgIds },
      entryType: 'appointment',
      startTime: { $lte: now },
      status: { $in: ['scheduled', 'confirmed'] },
      leadId: { $exists: true, $ne: null },
      $or: [{ outcomeNotes: null }, { outcomeNotes: { $exists: false } }, { outcomeNotes: '' }],
    })
      .select('organizationId leadId startTime status outcomeNotes customerMessagesOff')
      .limit(BATCH_LIMIT)
      .lean(),
    Lead.find({
      organizationId: { $in: orgIds },
      status: { $in: ELIGIBLE_STATUSES },
      phone: { $exists: true, $ne: '' },
      $and: [
        {
          $or: [
            { 'followUp.lastActivityAt': { $lte: untouchedBefore } },
            { 'followUp.lastActivityAt': null, createdAt: { $lte: untouchedBefore } },
            { 'followUp.lastActivityAt': { $exists: false }, createdAt: { $lte: untouchedBefore } },
          ],
        },
        {
          $or: [
            { 'followUp.aiFollowUpCount': { $lt: MAX_FOLLOWUPS } },
            { 'followUp.aiFollowUpCount': { $exists: false } },
          ],
        },
      ],
    })
      .select('organizationId firstName lastName phone email vehicle assignedTo followUp createdAt aiPausedAt')
      .limit(BATCH_LIMIT)
      .lean(),
    DealDeskDeal.find({
      organizationId: { $in: orgIds },
      stage: 'needs_info',
      'dead.at': null, 'duplicateOf.at': null,
    })
      .select('organizationId stage stageEnteredAt customer salesperson financeManager dealNumber')
      .limit(BATCH_LIMIT)
      .lean(),
  ]);

  return { firstTouch, awaiting, appointments, untouched, deals };
}

export async function runAiSalesRepSweep(now = new Date()): Promise<SalesRepSweepStats> {
  const stats = emptyStats();
  if (!isSalesRepEnvOn()) return stats;

  const selected = await selectSalesRepSweepCandidates(now);
  stats.scanned =
    selected.firstTouch.length + selected.awaiting.length + selected.appointments.length + selected.untouched.length + selected.deals.length;

  for (const lead of selected.firstTouch as any[]) {
    try {
      const settings = await resolveSalesRepSettings(lead.organizationId);
      if (!settings.active) { stats.skipped++; continue; }
      if (await leadHasOpenDealDeskDeal(lead.organizationId, lead._id)) {
        const { agentName } = await resolveAiAgentSettings(String(lead.organizationId));
        await handoffLead(lead, settings.displayName || agentName, 'New lead is attached to an open deal and needs a person');
        stats.firstTouchHandoffs++;
        continue;
      }
      const { agentName } = await resolveAiAgentSettings(String(lead.organizationId));
      await handoffLead(lead, settings.displayName || agentName, 'New lead had no first contact after 5 minutes');
      stats.firstTouchHandoffs++;
    } catch (err) {
      stats.errors++;
      logger.error({ err, leadId: lead._id }, '[AiSalesRepSweep] First-touch handoff failed');
    }
  }

  for (const lead of selected.awaiting as any[]) {
    try {
      if (!isWithinSendingHours(now)) { stats.skipped++; continue; }
      const lastRep = lead.followUp?.lastRepResponseAt ? new Date(lead.followUp.lastRepResponseAt).getTime() : 0;
      const awaiting = lead.followUp?.awaitingReplySince ? new Date(lead.followUp.awaitingReplySince).getTime() : 0;
      if (lastRep && awaiting && lastRep >= awaiting) { stats.skipped++; continue; }
      const settings = await resolveSalesRepSettings(lead.organizationId);
      if (!settings.active) { stats.skipped++; continue; }
      await handoffLead(lead, settings.displayName, 'Customer is waiting for a reply and the sales rep could not answer');
      stats.awaitingHandoffs++;
    } catch (err) {
      stats.errors++;
      logger.error({ err, leadId: lead._id }, '[AiSalesRepSweep] Awaiting-reply handoff failed');
    }
  }

  for (const appointment of selected.appointments as any[]) {
    try {
      if (appointment.customerMessagesOff) { stats.skipped++; continue; }
      if (typeof Appointment.findById === 'function') {
        const current: any = await Appointment.findById(appointment._id).select('customerMessagesOff').lean();
        if (current?.customerMessagesOff) { stats.skipped++; continue; }
      }
      const lead: any = await Lead.findOne({ _id: appointment.leadId, organizationId: appointment.organizationId }).lean();
      if (!lead) { stats.skipped++; continue; }
      const settings = await resolveSalesRepSettings(lead.organizationId);
      if (!settings.active) { stats.skipped++; continue; }
      await addLeadNoteAndNotify({
        organizationId: String(lead.organizationId),
        leadId: String(lead._id),
        text: 'Appointment time passed with no outcome logged.',
        authorType: 'ai',
        authorName: settings.displayName,
      }).catch(() => undefined);
      const sent = await sendProactiveFollowUp(lead, settings.displayName, 'The appointment time passed and we still need to confirm how it went.');
      if (sent) stats.appointmentFollowUps++;
      else stats.skipped++;
    } catch (err) {
      stats.errors++;
      logger.error({ err, appointmentId: appointment._id }, '[AiSalesRepSweep] Appointment follow-up failed');
    }
  }

  for (const lead of selected.untouched as any[]) {
    try {
      const settings = await resolveSalesRepSettings(lead.organizationId);
      if (!settings.active) { stats.skipped++; continue; }
      const sent = await sendProactiveFollowUp(lead, settings.displayName, 'Checking in because this lead has been quiet for two days.');
      if (sent) stats.untouchedFollowUps++;
      else stats.skipped++;
    } catch (err) {
      stats.errors++;
      logger.error({ err, leadId: lead._id }, '[AiSalesRepSweep] Untouched follow-up failed');
    }
  }

  for (const deal of selected.deals as any[]) {
    try {
      const settings = await resolveSalesRepSettings(deal.organizationId);
      if (!settings.active) { stats.skipped++; continue; }
      const deskSettings = await getSettings(String(deal.organizationId)).catch(() => null);
      const sla = deskSettings ? slaFor(deskSettings) : DEFAULT_SLA_MINUTES;
      if (slaStatus(deal.stage, deal.stageEnteredAt, sla as Record<string, number>, now.getTime()) !== 'late') {
        stats.skipped++;
        continue;
      }
      const leadId = deal.customer?.leadId;
      if (!leadId) { stats.skipped++; continue; }
      const owner = deal.financeManager?.name || deal.salesperson?.name || 'the assigned team';
      await addLeadNoteAndNotify({
        organizationId: String(deal.organizationId),
        leadId: String(leadId),
        text: `Deal Desk needs-info is past its stage SLA. ${owner} should follow up internally.`,
        authorType: 'ai',
        authorName: settings.displayName,
        mentionedUserIds: [deal.financeManager?.id, deal.salesperson?.id].filter(Boolean),
      });
      stats.dealNudges++;
    } catch (err) {
      stats.errors++;
      logger.error({ err, dealId: deal._id }, '[AiSalesRepSweep] Deal SLA nudge failed');
    }
  }

  return stats;
}

export function initAiSalesRepSweepScheduler(): void {
  if (!isSalesRepEnvOn()) {
    logger.info('[AiSalesRepSweep] Disabled. Set AI_SALES_REP_ENABLED=true to enable.');
    return;
  }

  cron.schedule(CRON_SCHEDULE, async () => {
    try {
      const stats = await runAiSalesRepSweep();
      if (stats.firstTouchHandoffs || stats.awaitingHandoffs || stats.appointmentFollowUps || stats.untouchedFollowUps || stats.dealNudges || stats.errors) {
        logger.info(stats, '[AiSalesRepSweep] Sweep complete');
      }
    } catch (err) {
      logger.error(err, '[AiSalesRepSweep] Sweep failed');
    }
  }, { timezone: 'America/Denver' });

  logger.info(`[AiSalesRepSweep] Initialized. Schedule: ${CRON_SCHEDULE} (America/Denver)`);
}
