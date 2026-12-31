const mockLeadFind = jest.fn();

jest.mock('../../src/models/lead.model', () => ({
  __esModule: true,
  default: { find: mockLeadFind },
}));

import {
  CAMPAIGN_BATCH_SIZE,
  MAX_CAMPAIGN_RECIPIENTS,
  batchNumberFor,
  campaignBatchCount,
  emailDedupeKey,
  overCampaignMaxMessage,
  phoneDedupeKey,
  uniqueBy,
} from '../../src/constants/campaignBatches';
import {
  campaignDiscoveryFilter,
  isBatchedCampaign,
  leadsStillInAudience,
  pendingRecipientFilter,
  releaseWaitingBatch,
  waitForNextBatchWhenDone,
} from '../../src/services/campaignBatches.service';
import { nextSendingDayStart } from '../../src/utils/sendingWindow';

describe('campaign batch numbers', () => {
  it('uses batches of 500 and a 5,000 lead ceiling', () => {
    expect(CAMPAIGN_BATCH_SIZE).toBe(500);
    expect(MAX_CAMPAIGN_RECIPIENTS).toBe(5000);
  });

  it.each([
    [0, 1],
    [1, 1],
    [500, 1],
    [501, 2],
    [1201, 3],
    [2221, 5],
    [5000, 10],
  ])('splits %p leads into %p batch(es)', (total, batches) => {
    expect(campaignBatchCount(total)).toBe(batches);
  });

  it.each([
    [0, 1],
    [499, 1],
    [500, 2],
    [999, 2],
    [1000, 3],
    [4999, 10],
  ])('puts recipient #%p (counting from 0) in batch %p', (index, batch) => {
    expect(batchNumberFor(index)).toBe(batch);
  });

  it('explains the 5,000 ceiling in plain words', () => {
    expect(overCampaignMaxMessage(7412)).toBe(
      'This audience has 7,412 leads. One campaign can reach up to 5,000 leads (10 batches of 500, one a day). Narrow your status filter before sending.',
    );
  });
});

describe('repeat contacts', () => {
  it('matches phone numbers on their last 10 digits', () => {
    expect(phoneDedupeKey('(801) 555-0123')).toBe('8015550123');
    expect(phoneDedupeKey('+1 801 555 0123')).toBe('8015550123');
    expect(phoneDedupeKey('8015550123')).toBe('8015550123');
    expect(phoneDedupeKey('  ')).toBe('');
    expect(phoneDedupeKey(undefined)).toBe('');
  });

  it('matches emails without caring about capitals or spaces', () => {
    expect(emailDedupeKey(' Ana@Example.COM ')).toBe('ana@example.com');
    expect(emailDedupeKey(null)).toBe('');
  });

  it('keeps the first row for each contact and drops rows with no contact', () => {
    const rows = [
      { id: 1, phone: '801-555-0123' },
      { id: 2, phone: '' },
      { id: 3, phone: '+18015550123' },
      { id: 4, phone: '801-555-0199' },
    ];
    expect(uniqueBy(rows, (row) => phoneDedupeKey(row.phone)).map((row) => row.id)).toEqual([1, 4]);
  });
});

describe('batched campaign queries', () => {
  const now = new Date('2026-12-04T16:30:00.000Z');

  it('only treats campaigns with more than one batch as batched', () => {
    expect(isBatchedCampaign({ batchCount: 3 })).toBe(true);
    expect(isBatchedCampaign({ batchCount: 1 })).toBe(false);
    expect(isBatchedCampaign({})).toBe(false);
  });

  it('skips campaigns that are waiting for a later day when looking for work', () => {
    expect(campaignDiscoveryFilter(now)).toEqual({
      $or: [
        { status: 'queued' },
        { status: 'sending', nextBatchAt: { $not: { $gt: now } } },
        { status: 'scheduled', scheduledAt: { $lte: now } },
      ],
    });
  });

  it('only picks recipients from batches that have been released', () => {
    expect(pendingRecipientFilter({ _id: 'c1', batchCount: 3, currentBatch: 2 })).toEqual({
      campaignId: 'c1',
      status: 'pending',
      batchNumber: { $lte: 2 },
    });
    expect(pendingRecipientFilter({ _id: 'c2', batchCount: 1, currentBatch: 1 })).toEqual({ campaignId: 'c2', status: 'pending' });
  });
});

describe('releaseWaitingBatch', () => {
  const now = new Date('2026-12-04T16:30:00.000Z');
  const model: any = { findOneAndUpdate: jest.fn(), findOne: jest.fn() };

  beforeEach(() => jest.clearAllMocks());

  it('keeps going with the current batch when nothing is waiting', async () => {
    const campaign = { _id: 'c1', status: 'sending', nextBatchAt: null };
    await expect(releaseWaitingBatch(model, campaign, now)).resolves.toBe(campaign);
    expect(model.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it('does nothing while the next batch time has not come', async () => {
    const campaign = { _id: 'c1', status: 'sending', nextBatchAt: new Date('2026-12-05T16:00:00.000Z') };
    await expect(releaseWaitingBatch(model, campaign, now)).resolves.toBeNull();
    expect(model.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it('releases the next batch once in one write when its time has come', async () => {
    const released = { _id: 'c1', currentBatch: 2 };
    model.findOneAndUpdate.mockResolvedValue(released);
    const campaign = { _id: 'c1', status: 'sending', nextBatchAt: new Date('2026-12-04T16:00:00.000Z') };

    await expect(releaseWaitingBatch(model, campaign, now)).resolves.toBe(released);
    expect(model.findOneAndUpdate).toHaveBeenCalledWith(
      { _id: 'c1', status: 'sending', nextBatchAt: { $lte: now } },
      { $inc: { currentBatch: 1 }, $unset: { nextBatchAt: 1 } },
      { new: true },
    );
  });

  it('picks up the batch another sweep already released instead of skipping a batch', async () => {
    model.findOneAndUpdate.mockResolvedValue(null);
    const already = { _id: 'c1', currentBatch: 2, nextBatchAt: null };
    model.findOne.mockResolvedValue(already);
    const campaign = { _id: 'c1', status: 'sending', nextBatchAt: new Date('2026-12-04T16:00:00.000Z') };

    await expect(releaseWaitingBatch(model, campaign, now)).resolves.toBe(already);
    expect(model.findOne).toHaveBeenCalledWith({ _id: 'c1', status: 'sending', nextBatchAt: null });
  });

  it('returns nothing when the campaign is gone', async () => {
    await expect(releaseWaitingBatch(model, null, now)).resolves.toBeNull();
  });
});

describe('waitForNextBatchWhenDone', () => {
  const now = new Date('2026-12-03T17:00:00.000Z');
  const model: any = { updateOne: jest.fn() };
  const lastRecipient = jest.fn();
  const recipients: any = { countDocuments: jest.fn(), findOne: jest.fn() };

  beforeEach(() => {
    jest.clearAllMocks();
    model.updateOne.mockResolvedValue({ modifiedCount: 1 });
    lastRecipient.mockResolvedValue({ updatedAt: new Date('2026-12-03T16:45:00.000Z') });
    recipients.findOne.mockReturnValue({ sort: () => ({ select: () => ({ lean: lastRecipient }) }) });
  });

  it('does nothing for a single-batch campaign', async () => {
    await expect(waitForNextBatchWhenDone(model, recipients, { _id: 'c1', batchCount: 1, currentBatch: 1 }, ['pending'], now)).resolves.toBe(false);
    expect(recipients.countDocuments).not.toHaveBeenCalled();
  });

  it('does nothing on the last batch', async () => {
    await expect(waitForNextBatchWhenDone(model, recipients, { _id: 'c1', batchCount: 3, currentBatch: 3 }, ['pending'], now)).resolves.toBe(false);
    expect(model.updateOne).not.toHaveBeenCalled();
  });

  it('keeps sending while the current batch still has people left', async () => {
    recipients.countDocuments.mockResolvedValue(4);
    await expect(waitForNextBatchWhenDone(model, recipients, { _id: 'c1', batchCount: 3, currentBatch: 2 }, ['pending', 'processing'], now)).resolves.toBe(false);
    expect(recipients.countDocuments).toHaveBeenCalledWith({ campaignId: 'c1', status: { $in: ['pending', 'processing'] }, batchNumber: { $lte: 2 } });
    expect(model.updateOne).not.toHaveBeenCalled();
  });

  it('sets the next batch for 9 AM Denver the next day once the current batch is done', async () => {
    recipients.countDocuments.mockResolvedValue(0);
    await expect(waitForNextBatchWhenDone(model, recipients, { _id: 'c1', batchCount: 3, currentBatch: 2 }, ['pending'], now)).resolves.toBe(true);
    expect(model.updateOne).toHaveBeenCalledWith(
      { _id: 'c1', status: 'sending', currentBatch: 2, nextBatchAt: null },
      { $set: { nextBatchAt: nextSendingDayStart(now) } },
    );
    expect(nextSendingDayStart(now).toISOString()).toBe('2026-12-04T16:00:00.000Z');
    expect(recipients.findOne).toHaveBeenCalledWith({ campaignId: 'c1', batchNumber: 2 });
  });

  it('counts the next day from when the batch really finished, so a check that runs late does not lose a day', async () => {
    recipients.countDocuments.mockResolvedValue(0);
    lastRecipient.mockResolvedValue({ updatedAt: new Date('2026-12-05T02:59:30.000Z') });
    const lateCheck = new Date('2026-12-05T16:00:20.000Z');
    await waitForNextBatchWhenDone(model, recipients, { _id: 'c1', batchCount: 3, currentBatch: 1 }, ['pending', 'processing'], lateCheck);
    expect(model.updateOne).toHaveBeenCalledWith(
      { _id: 'c1', status: 'sending', currentBatch: 1, nextBatchAt: null },
      { $set: { nextBatchAt: new Date('2026-12-05T16:00:00.000Z') } },
    );
  });

  it('uses the time of the check when it cannot tell when the batch finished', async () => {
    recipients.countDocuments.mockResolvedValue(0);
    lastRecipient.mockResolvedValue(null);
    await waitForNextBatchWhenDone(model, recipients, { _id: 'c1', batchCount: 3, currentBatch: 2 }, ['pending'], now);
    expect(model.updateOne).toHaveBeenCalledWith(expect.anything(), { $set: { nextBatchAt: nextSendingDayStart(now) } });
  });
});

describe('leadsStillInAudience', () => {
  beforeEach(() => jest.clearAllMocks());

  it('does not look anything up for a single-batch campaign', async () => {
    await expect(leadsStillInAudience({ batchCount: 1 }, [{ leadId: 'l1' }])).resolves.toBeNull();
    expect(mockLeadFind).not.toHaveBeenCalled();
  });

  it('returns the leads that still have one of the campaign statuses', async () => {
    const lean = jest.fn().mockResolvedValue([{ _id: 'l1' }]);
    mockLeadFind.mockReturnValue({ select: jest.fn(() => ({ lean })) });

    const kept = await leadsStillInAudience(
      { batchCount: 2, organizationId: 'org-1', audienceStatuses: ['New', 'Contacted'] },
      [{ leadId: 'l1' }, { leadId: 'l2' }],
    );

    expect(Array.from(kept || [])).toEqual(['l1']);
    expect(mockLeadFind).toHaveBeenCalledWith({
      _id: { $in: ['l1', 'l2'] },
      organizationId: 'org-1',
      'combinedInto.leadId': { $exists: false },
      status: { $in: ['New', 'Contacted'] },
    });
  });

  it('only leaves out Not a Lead, Test Lead, and combined leads when the campaign had no status filter', async () => {
    const lean = jest.fn().mockResolvedValue([]);
    mockLeadFind.mockReturnValue({ select: jest.fn(() => ({ lean })) });

    await leadsStillInAudience({ batchCount: 2, organizationId: 'org-1', audienceStatuses: [] }, [{ leadId: 'l1' }]);

    expect(mockLeadFind.mock.calls[0][0]).toEqual({
      _id: { $in: ['l1'] },
      organizationId: 'org-1',
      'combinedInto.leadId': { $exists: false },
      status: { $nin: ['Not a Lead', 'Test Lead'] },
    });
  });
});
