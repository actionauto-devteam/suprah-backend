/**
 * Duplicate stock warning. On unless DEAL_DESK_DUPLICATE_STOCK_WARNING is
 * false, 0, off, or no. While it is off, summary and detail payloads do not
 * grow new fields.
 */
jest.mock('../../src/services/dealDesk/boot', () => ({ bootDealDesk: jest.fn() }));

import fs from 'fs';
import path from 'path';
import express from 'express';
import request from 'supertest';
import { Types } from 'mongoose';
import DealDeskDeal from '../../src/models/DealDeskDeal.model';
import {
  DEAL_STAGES,
  STOCK_HOLDING_STAGES,
} from '../../src/services/dealDesk/constants';
import {
  applyVehicleStockKey,
  duplicateStockWarningEnabled,
  groupOpenDuplicateStock,
  hasOtherOpenStock,
  holdsStock,
  normalizeStockNumber,
  openStockCountPipeline,
  openStockReportFilter,
  updateChangesStock,
} from '../../src/services/dealDesk/duplicateStock';
import { findOpenDuplicateStock, summarizeDeals } from '../../src/services/dealDesk/duplicateStockQuery';
import { toDealDetail, toDealSummary } from '../../src/services/dealDesk/serialize';
import { emitDealChanged, setDealDeskNamespace } from '../../src/services/dealDesk/realtime';
import dealDeskRouter from '../../src/routes/dealDesk.routes';

const FLAG = 'DEAL_DESK_DUPLICATE_STOCK_WARNING';
const ORG = '507f1f77bcf86cd799439011';
const OTHER_ORG = '507f1f77bcf86cd799439012';
const DEAL_A = '507f1f77bcf86cd7994390aa';
const DEAL_B = '507f1f77bcf86cd7994390bb';

const deal = (overrides: Record<string, unknown> = {}) => ({
  _id: DEAL_A,
  dealNumber: 193,
  source: 'crm',
  stage: 'submitted',
  customer: { firstName: 'Ann', lastName: 'Lee' },
  salesperson: { id: 'sp', name: 'Sam Sales' },
  vehicle: { stockNumber: 'M21690' },
  fourSquare: {},
  documents: [],
  organizationId: ORG,
  ...overrides,
});

let previousFlag: string | undefined;

beforeEach(() => {
  previousFlag = process.env[FLAG];
  delete process.env[FLAG];
});

afterEach(() => {
  if (previousFlag === undefined) delete process.env[FLAG];
  else process.env[FLAG] = previousFlag;
  jest.restoreAllMocks();
  setDealDeskNamespace({ to: () => ({ emit: () => undefined }) });
});

describe('stock number matching', () => {
  test('trims and uppercases, and ignores blanks', () => {
    expect(normalizeStockNumber(' m21690 ')).toBe('M21690');
    expect(normalizeStockNumber('l22756')).toBe('L22756');
    expect(normalizeStockNumber('   ')).toBe('');
    expect(normalizeStockNumber('')).toBe('');
    expect(normalizeStockNumber(null)).toBe('');
    expect(normalizeStockNumber(undefined)).toBe('');
  });

  test('an open deal is anything not funded, cancelled, or dead', () => {
    expect(STOCK_HOLDING_STAGES).toEqual(DEAL_STAGES.filter((stage) => stage !== 'funded' && stage !== 'cancelled'));
    expect(holdsStock({ stage: 'draft' })).toBe(true);
    expect(holdsStock({ stage: 'signed' })).toBe(true);
    expect(holdsStock({ stage: 'submitted' })).toBe(true);
    expect(holdsStock({ stage: 'funded' })).toBe(false);
    expect(holdsStock({ stage: 'cancelled' })).toBe(false);
    expect(holdsStock({ stage: 'submitted', dead: { at: new Date() } })).toBe(false);
    expect(holdsStock({ stage: 'in_fi', dead: { at: null } })).toBe(true);
  });

  test('a stock change ignores case and surrounding spaces', () => {
    expect(updateChangesStock('M21690', { 'vehicle.price': 1 }, [])).toBe(false);
    expect(updateChangesStock('M21690', { 'vehicle.stockNumber': ' m21690 ' }, [])).toBe(false);
    expect(updateChangesStock('M21690', { 'vehicle.stockNumber': 'L22756' }, [])).toBe(true);
    expect(updateChangesStock('M21690', {}, ['vehicle.stockNumber'])).toBe(true);
    expect(updateChangesStock('', {}, ['vehicle.stockNumber'])).toBe(false);
  });

  test('the warning is on unless it is false, 0, off, or no', () => {
    delete process.env[FLAG];
    expect(duplicateStockWarningEnabled()).toBe(true);
    process.env[FLAG] = '';
    expect(duplicateStockWarningEnabled()).toBe(true);
    process.env[FLAG] = '   ';
    expect(duplicateStockWarningEnabled()).toBe(true);
    process.env[FLAG] = 'true';
    expect(duplicateStockWarningEnabled()).toBe(true);
    for (const off of ['false', 'FALSE', '0', 'off', 'OFF', 'no', 'No']) {
      process.env[FLAG] = off;
      expect(duplicateStockWarningEnabled()).toBe(false);
    }
  });
});

describe('current duplicate groups', () => {
  test('M21690 is on #193 and #279, and L22756 is on #260 and #121', () => {
    const groups = groupOpenDuplicateStock([
      { organizationId: ORG, _id: 'a', dealNumber: 193, stage: 'submitted', stockNumber: 'M21690', customerName: 'Ann Lee', salespersonName: 'Sam Sales' },
      { organizationId: ORG, _id: 'b', dealNumber: 279, stage: 'in_fi', stockNumber: ' m21690 ', customer: { firstName: 'Bo', lastName: 'Ng' }, salesperson: { name: 'Pat Desk' } },
      { organizationId: ORG, _id: 'c', dealNumber: 260, stage: 'signed', vehicle: { stockNumber: 'L22756' }, customerName: 'Cia Ott', salespersonName: 'Sam Sales' },
      { organizationId: ORG, _id: 'd', dealNumber: 121, stage: 'draft', vehicle: { stockNumber: 'l22756' }, customerName: 'Dee Fox', salespersonName: 'Riley' },
      { organizationId: ORG, _id: 'e', dealNumber: 999, stage: 'funded', stockNumber: 'L22756', customerName: 'Funded', salespersonName: 'Sam Sales' },
      { organizationId: ORG, _id: 'f', dealNumber: 998, stage: 'cancelled', stockNumber: 'M21690', customerName: 'Cancelled', salespersonName: 'Sam Sales' },
      { organizationId: ORG, _id: 'g', dealNumber: 997, stage: 'submitted', stockNumber: 'L22756', dead: { at: new Date() }, customerName: 'Dead', salespersonName: 'Sam Sales' },
      { organizationId: ORG, _id: 'h', dealNumber: 50, stage: 'draft', stockNumber: '   ', customerName: 'Blank', salespersonName: 'Sam Sales' },
      { organizationId: ORG, _id: 'i', dealNumber: 51, stage: 'draft', stockNumber: '', customerName: 'Empty', salespersonName: 'Sam Sales' },
      { organizationId: OTHER_ORG, _id: 'j', dealNumber: 193, stage: 'submitted', stockNumber: 'M21690', customerName: 'Other Org', salespersonName: 'Sam Sales' },
    ]);

    expect(groups).toEqual([
      {
        organizationId: ORG,
        stockNumber: 'L22756',
        deals: [
          { dealId: 'd', dealNumber: 121, customerName: 'Dee Fox', salespersonName: 'Riley', stage: 'draft' },
          { dealId: 'c', dealNumber: 260, customerName: 'Cia Ott', salespersonName: 'Sam Sales', stage: 'signed' },
        ],
      },
      {
        organizationId: ORG,
        stockNumber: 'M21690',
        deals: [
          { dealId: 'a', dealNumber: 193, customerName: 'Ann Lee', salespersonName: 'Sam Sales', stage: 'submitted' },
          { dealId: 'b', dealNumber: 279, customerName: 'Bo Ng', salespersonName: 'Pat Desk', stage: 'in_fi' },
        ],
      },
    ]);
  });

  test('the report query is a read of open deals and does not write', () => {
    expect(openStockReportFilter()).toEqual({
      stage: { $in: STOCK_HOLDING_STAGES },
      'dead.at': null,
      'duplicateOf.at': null,
      'vehicle.stockNumber': { $type: 'string', $gt: '' },
    });
    const source = fs.readFileSync(path.join(__dirname, '../../src/scripts/report-duplicate-deal-stock.ts'), 'utf8');
    expect(source).toMatch(/groupOpenDuplicateStock/);
    expect(source).toMatch(/\.find\(/);
    expect(source).not.toMatch(/\.(save|updateOne|updateMany|findOneAndUpdate|deleteOne|deleteMany|bulkWrite|insertMany|replaceOne)\s*\(/);
    expect(source).not.toMatch(/createIndex|ensureIndexes|syncIndexes|dropIndex/);
  });
});

describe('payload shape', () => {
  test('flag off leaves summaries, details, and the socket payload unchanged', () => {
    process.env[FLAG] = 'false';
    const summary = toDealSummary(deal(), { hasDuplicateStock: true });
    const detail = toDealDetail({ ...deal(), vehicle: { stockNumber: 'M21690', stockKey: 'M21690', year: 2021, make: 'Ford', model: 'F-150' } }, {
      duplicateStock: [{ dealId: DEAL_B, dealNumber: 279, customerName: 'Bo Ng', salespersonName: 'Pat Desk', stage: 'in_fi' }],
    });
    expect(summary).not.toHaveProperty('hasDuplicateStock');
    expect(summary).not.toHaveProperty('duplicateStock');
    expect(detail).not.toHaveProperty('hasDuplicateStock');
    expect(detail).not.toHaveProperty('duplicateStock');
    expect(detail.vehicle).toEqual({ stockNumber: 'M21690', year: 2021, make: 'Ford', model: 'F-150' });
  });

  test('flag on adds the boolean to summaries and the list to detail', () => {
    process.env[FLAG] = 'true';
    const summary = toDealSummary(deal(), { hasDuplicateStock: true });
    const clear = toDealSummary(deal(), { hasDuplicateStock: false });
    const detail = toDealDetail(deal(), {
      duplicateStock: [{ dealId: DEAL_B, dealNumber: 279, customerName: 'Bo Ng', salespersonName: 'Pat Desk', stage: 'in_fi' }],
    });
    const alone = toDealDetail(deal(), { duplicateStock: [] });
    expect(summary.hasDuplicateStock).toBe(true);
    expect(summary).not.toHaveProperty('duplicateStock');
    expect(clear.hasDuplicateStock).toBe(false);
    expect(detail.hasDuplicateStock).toBe(true);
    expect(detail.duplicateStock).toEqual([
      { dealId: DEAL_B, dealNumber: 279, customerName: 'Bo Ng', salespersonName: 'Pat Desk', stage: 'in_fi' },
    ]);
    expect(alone.hasDuplicateStock).toBe(false);
    expect(alone.duplicateStock).toEqual([]);
    expect(toDealSummary(deal())).not.toHaveProperty('hasDuplicateStock');
  });
});

describe('lookups', () => {
  test('a single deal search is org-scoped and skips itself, funded, cancelled, and dead', async () => {
    const { find } = mockFind([
      { _id: DEAL_B, dealNumber: 279, stage: 'in_fi', customer: { firstName: 'Bo', lastName: 'Ng' }, salesperson: { name: 'Pat Desk' } },
    ]);
    const hits = await findOpenDuplicateStock({ organizationId: ORG, stockNumber: ' m21690 ', excludeDealId: DEAL_A });
    expect(hits).toEqual([
      { dealId: DEAL_B, dealNumber: 279, customerName: 'Bo Ng', salespersonName: 'Pat Desk', stage: 'in_fi' },
    ]);
    const filter = find.mock.calls[0][0];
    expect(String(filter.organizationId)).toBe(ORG);
    expect(filter.stage.$in).toEqual(expect.arrayContaining(['draft', 'signed', 'submitted']));
    expect(filter.stage.$in).not.toContain('funded');
    expect(filter.stage.$in).not.toContain('cancelled');
    expect(filter['dead.at']).toBeNull();
    expect(filter['duplicateOf.at']).toBeNull();
    expect(String(filter._id.$ne)).toBe(DEAL_A);
    expect(filter.$or[0]['vehicle.stockKey']).toBe('M21690');
    expect(filter.$or[1].$expr.$eq[1]).toBe('M21690');
  });

  test('blank stock and a blank page do not query', async () => {
    const find = jest.spyOn(DealDeskDeal, 'find');
    const aggregate = jest.spyOn(DealDeskDeal, 'aggregate');
    await expect(findOpenDuplicateStock({ organizationId: ORG, stockNumber: '   ' })).resolves.toEqual([]);
    process.env[FLAG] = 'true';
    await expect(summarizeDeals(ORG, [])).resolves.toEqual([]);
    expect(find).not.toHaveBeenCalled();
    expect(aggregate).not.toHaveBeenCalled();
  });

  test('the queue counts every stock on the page with one aggregate', async () => {
    process.env[FLAG] = 'true';
    const aggregate = jest.spyOn(DealDeskDeal, 'aggregate').mockResolvedValue([
      { _id: 'M21690', count: 2 },
      { _id: 'L22756', count: 1 },
    ] as any);
    const deals = [
      deal(),
      deal({ _id: DEAL_B, dealNumber: 279, vehicle: { stockNumber: ' m21690 ' } }),
      deal({ _id: '507f1f77bcf86cd7994390cc', dealNumber: 260, stage: 'signed', vehicle: { stockNumber: 'L22756' } }),
      deal({ _id: '507f1f77bcf86cd7994390dd', dealNumber: 10, vehicle: { stockNumber: '   ' } }),
    ];
    const summaries = await summarizeDeals(ORG, deals);
    expect(aggregate).toHaveBeenCalledTimes(1);
    const pipeline = aggregate.mock.calls[0][0] as any[];
    expect(pipeline.filter((stage) => stage.$group).length).toBe(1);
    expect(pipeline[0].$match.stage.$in).toEqual(STOCK_HOLDING_STAGES);
    expect(pipeline[0].$match['dead.at']).toBeNull();
    expect(pipeline[0].$match['duplicateOf.at']).toBeNull();
    expect(String(pipeline[0].$match.organizationId)).toBe(ORG);
    expect(openStockCountPipeline(ORG, ['M21690'])).toHaveLength(4);
    expect(summaries.map((row) => row.hasDuplicateStock)).toEqual([true, true, false, false]);
    expect(summaries[0]).not.toHaveProperty('duplicateStock');
  });

  test('flag off does not count and does not add the boolean', async () => {
    process.env[FLAG] = '0';
    const aggregate = jest.spyOn(DealDeskDeal, 'aggregate');
    const summaries = await summarizeDeals(ORG, [deal(), deal({ _id: DEAL_B, dealNumber: 279 })]);
    expect(aggregate).not.toHaveBeenCalled();
    expect(summaries.every((row) => !Object.prototype.hasOwnProperty.call(row, 'hasDuplicateStock'))).toBe(true);
  });

  test('a deal is flagged only when another open deal holds that stock', () => {
    const counts = new Map([['M21690', 2], ['L22756', 1]]);
    expect(hasOtherOpenStock(deal(), counts)).toBe(true);
    expect(hasOtherOpenStock(deal({ vehicle: { stockNumber: 'L22756' }, stage: 'signed' }), counts)).toBe(false);
    expect(hasOtherOpenStock(deal({ stage: 'funded', vehicle: { stockNumber: 'L22756' } }), counts)).toBe(true);
    expect(hasOtherOpenStock(deal({ vehicle: { stockNumber: '' } }), counts)).toBe(false);
    expect(hasOtherOpenStock({ stage: 'submitted', dead: { at: new Date() }, vehicle: { stockNumber: 'M21690' } }, counts)).toBe(true);
  });
});

describe('deal:upsert', () => {
  test('flag off emits the summary with no extra field and no lookup', () => {
    process.env[FLAG] = 'off';
    const emit = jest.fn();
    const find = jest.spyOn(DealDeskDeal, 'find');
    setDealDeskNamespace({ to: () => ({ emit }) });
    emitDealChanged(deal(), 'created');
    expect(find).not.toHaveBeenCalled();
    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit.mock.calls[0][0]).toBe('deal:upsert');
    expect(emit.mock.calls[0][1].reason).toBe('created');
    expect(emit.mock.calls[0][1].deal).not.toHaveProperty('hasDuplicateStock');
  });

  test('a deal with no stock number emits immediately with the flag cleared', () => {
    const emit = jest.fn();
    const find = jest.spyOn(DealDeskDeal, 'find');
    setDealDeskNamespace({ to: () => ({ emit }) });
    emitDealChanged(deal({ vehicle: {} }), 'edited');
    expect(find).not.toHaveBeenCalled();
    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit.mock.calls[0][1].deal.hasDuplicateStock).toBe(false);
  });

  test('flag on marks the card when another open deal has the stock', async () => {
    process.env[FLAG] = 'true';
    const emit = jest.fn();
    setDealDeskNamespace({ to: () => ({ emit }) });
    mockFind([
      { _id: DEAL_B, dealNumber: 279, stage: 'submitted', customer: { firstName: 'Bo', lastName: 'Ng' }, salesperson: { name: 'Pat Desk' } },
    ]);
    emitDealChanged(deal(), 'edited');
    await new Promise((resolve) => setImmediate(resolve));
    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit.mock.calls[0][0]).toBe('deal:upsert');
    expect(emit.mock.calls[0][1].deal.hasDuplicateStock).toBe(true);
    expect(emit.mock.calls[0][1].deal).not.toHaveProperty('duplicateStock');
  });
});

describe('stock key index', () => {
  test('indexes organization plus the normalized stock number, excluding blanks', () => {
    const indexes = DealDeskDeal.schema.indexes() as [Record<string, unknown>, Record<string, unknown>][];
    expect(indexes).toEqual(expect.arrayContaining([
      [
        { organizationId: 1, 'vehicle.stockKey': 1 },
        expect.objectContaining({
          name: 'org_vehicle_stockKey',
          partialFilterExpression: { 'vehicle.stockKey': { $gt: '' } },
        }),
      ],
    ]));
  });

  test('save stores the normalized key and clears it when the stock is blank', async () => {
    const doc: any = new DealDeskDeal({
      organizationId: new Types.ObjectId(ORG),
      dealNumber: 193,
      vehicle: { stockNumber: ' m21690 ' },
    });
    await runPreSave(doc);
    expect(doc.get('vehicle.stockKey')).toBe('M21690');

    doc.set('vehicle.stockNumber', '   ');
    await runPreSave(doc);
    expect(doc.get('vehicle.stockKey')).toBeUndefined();

    const target: { vehicle?: { stockNumber?: string; stockKey?: string }; set: jest.Mock } = {
      vehicle: { stockNumber: 'l22756' },
      set: jest.fn(),
    };
    applyVehicleStockKey(target);
    expect(target.set).toHaveBeenCalledWith('vehicle.stockKey', 'L22756');
  });
});

describe('GET /api/crm/deal-desk/deals/stock-check', () => {
  const app = express();
  app.use(express.json());
  app.use('/api/crm/deal-desk', dealDeskRouter);
  app.use((error: any, _req: any, res: any, _next: any) => {
    res.status(error.statusCode || 500).json({ message: error.message });
  });

  test('is mounted ahead of /deals/:id and requires CRM auth', async () => {
    const routes = (dealDeskRouter as any).stack
      .filter((layer: any) => layer.route)
      .map((layer: any) => ({ path: layer.route.path, get: !!layer.route.methods.get }));
    const stock = routes.findIndex((row: { path: string; get: boolean }) => row.path === '/deals/stock-check' && row.get);
    const byId = routes.findIndex((row: { path: string; get: boolean }) => row.path === '/deals/:id' && row.get);
    expect(stock).toBeGreaterThanOrEqual(0);
    expect(byId).toBeGreaterThan(stock);

    const res = await request(app).get('/api/crm/deal-desk/deals/stock-check').query({ stockNumber: 'M21690' });
    expect(res.status).toBe(401);
    expect(res.status).not.toBe(404);
  });
});

function mockFind(rows: any[]) {
  const lean = jest.fn().mockResolvedValue(rows);
  const sort = jest.fn().mockReturnValue({ lean });
  const select = jest.fn().mockReturnValue({ sort });
  const find = jest.spyOn(DealDeskDeal, 'find').mockReturnValue({ select } as any);
  return { find, select, sort, lean };
}

function runPreSave(doc: any): Promise<void> {
  return new Promise((resolve, reject) => {
    const hooks = (DealDeskDeal.schema as any).s.hooks;
    hooks.execPre('save', doc, (error?: Error) => (error ? reject(error) : resolve()));
  });
}
