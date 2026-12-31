/**
 * Marking a deal Signed requires a finance manager on deal.financeManager.
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import { ApiError } from '../../src/utils/ApiError';
import {
  SIGNED_REQUIRES_FM_MESSAGE,
  assertFinanceManagerForSigned,
  financeManagerAssigned,
} from '../../src/services/dealDesk/signedFm';

describe('finance manager required before Signed', () => {
  test('a deal with financeManager.id is assigned', () => {
    expect(financeManagerAssigned({ financeManager: { id: 'fm-1', name: 'Riley FM' } })).toBe(true);
  });

  test('missing, empty, or name-only finance manager is not assigned', () => {
    expect(financeManagerAssigned({})).toBe(false);
    expect(financeManagerAssigned({ financeManager: null })).toBe(false);
    expect(financeManagerAssigned({ financeManager: { name: 'Riley FM' } })).toBe(false);
    expect(financeManagerAssigned({ financeManager: { id: '' } })).toBe(false);
  });

  test('Signed fails with a clear 400 when no FM is on the deal', () => {
    try {
      assertFinanceManagerForSigned({ financeManager: null });
      throw new Error('expected Signed to fail');
    } catch (err) {
      expect(err).toBeInstanceOf(ApiError);
      expect((err as ApiError).statusCode).toBe(400);
      expect((err as ApiError).message).toBe(SIGNED_REQUIRES_FM_MESSAGE);
    }
  });

  test('a deal that already has an FM can be marked Signed', () => {
    expect(() => assertFinanceManagerForSigned({ financeManager: { id: 'fm-1', name: 'Riley FM' } })).not.toThrow();
  });

  test('a pending financeManager set on the same transition counts', () => {
    expect(() =>
      assertFinanceManagerForSigned({ financeManager: null }, { financeManager: { id: 'fm-2', name: 'Riley FM' } }),
    ).not.toThrow();
  });

  test('transition() is the only stage writer and enforces the FM check', () => {
    const queue = readFileSync(join(__dirname, '../../src/services/dealDesk/queue.ts'), 'utf8');
    expect(queue).toMatch(/if \(to === 'signed'\) \{/);
    expect(queue).toMatch(/ensureFinanceManagerForSigned\(deal, actor, roles, opts\.set\)/);

    const controller = readFileSync(join(__dirname, '../../src/controllers/dealDesk.controller.ts'), 'utf8');
    // Mark signed and undo Funded both call transition(); neither writes stage itself.
    expect(controller).toMatch(/force: to === 'signed'/);
    expect(controller).toMatch(/transition\(deal, 'signed'/);
    expect(controller).not.toMatch(/\$set:\s*\{[^}]*stage:\s*['"]signed['"]/);
  });
});
