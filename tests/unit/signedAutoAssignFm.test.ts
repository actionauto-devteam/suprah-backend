/**
 * Pickup, salesperson claim, and Signed fill an empty finance manager.
 * An existing FM is never overwritten. A role that cannot be an FM still gets 400.
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import { ApiError } from '../../src/utils/ApiError';
import {
  SIGNED_FM_ROLE_MESSAGE,
  SIGNED_REQUIRES_FM_MESSAGE,
  canBeFinanceManager,
  ensureFinanceManagerForSigned,
  financeManagerIfEmpty,
  signingFinanceManagerOverride,
} from '../../src/services/dealDesk/signedFm';
import type { Actor } from '../../src/services/dealDesk/access';

const fm: Actor = { id: '64b0000000000000000000f1', name: 'Riley FM', role: 'employee', orgId: 'org1' };
const manager: Actor = { id: '64b0000000000000000000a1', name: 'Morgan Manager', role: 'manager', orgId: 'org1' };
const sales: Actor = { id: '64b0000000000000000000s1', name: 'Sam Sales', role: 'employee', orgId: 'org1' };

describe('auto-assign finance manager', () => {
  test('an active FM who signs another FM’s deal takes the assignment', () => {
    const nick = { id: '64b0000000000000000000n1', name: 'Nick' };
    expect(signingFinanceManagerOverride({ financeManager: nick }, fm, { isFm: true })).toMatchObject({ name: 'Riley FM' });
    expect(String(signingFinanceManagerOverride({ financeManager: nick }, fm, { isFm: true })?.id)).toBe(fm.id);
    expect(signingFinanceManagerOverride({ financeManager: { id: fm.id, name: fm.name } }, fm, { isFm: true })).toBeNull();
    expect(signingFinanceManagerOverride({ financeManager: nick }, manager, { isFm: false })).toBeNull();
    expect(signingFinanceManagerOverride({ financeManager: null }, fm, { isFm: true })).toBeNull();
  });

  test('pickup or claim fills an empty FM and leaves an existing FM alone', () => {
    expect(financeManagerIfEmpty({ financeManager: null }, fm)).toMatchObject({ name: 'Riley FM' });
    expect(String(financeManagerIfEmpty({}, fm)?.id)).toBe(fm.id);
    expect(financeManagerIfEmpty({ financeManager: { id: 'fm-keep', name: 'Keep FM' } }, fm)).toBeNull();
  });

  test('Signed assigns an FM or manager when none is on the deal', () => {
    expect(canBeFinanceManager({ isFm: true, isManager: false })).toBe(true);
    expect(canBeFinanceManager({ isFm: false, isManager: true })).toBe(true);
    expect(canBeFinanceManager({ isFm: false, isManager: false })).toBe(false);

    const assigned = ensureFinanceManagerForSigned({ financeManager: null }, fm, { isFm: true, isManager: false });
    expect(assigned).toMatchObject({ name: 'Riley FM' });
    expect(String(assigned?.id)).toBe(fm.id);

    const byManager = ensureFinanceManagerForSigned({ financeManager: null }, manager, { isFm: false, isManager: true });
    expect(byManager).toMatchObject({ name: 'Morgan Manager' });
  });

  test('Signed does not overwrite an existing FM', () => {
    expect(
      ensureFinanceManagerForSigned(
        { financeManager: { id: 'fm-keep', name: 'Keep FM' } },
        fm,
        { isFm: true, isManager: false },
      ),
    ).toBeNull();
    expect(
      ensureFinanceManagerForSigned({ financeManager: null }, fm, { isFm: true, isManager: false }, { financeManager: { id: 'fm-2' } }),
    ).toBeNull();
  });

  test('Signed still 400s when the acting role cannot be an FM', () => {
    try {
      ensureFinanceManagerForSigned({ financeManager: null }, sales, { isFm: false, isManager: false });
      throw new Error('expected Signed to fail');
    } catch (err) {
      expect(err).toBeInstanceOf(ApiError);
      expect((err as ApiError).statusCode).toBe(400);
      expect((err as ApiError).message).toBe(SIGNED_FM_ROLE_MESSAGE);
    }
  });

  test('Signed still 400s when there is no acting user and no FM', () => {
    try {
      ensureFinanceManagerForSigned({ financeManager: null }, null, null);
      throw new Error('expected Signed to fail');
    } catch (err) {
      expect((err as ApiError).message).toBe(SIGNED_REQUIRES_FM_MESSAGE);
    }
  });

  test('pickup, salesperson claim, and Signed record the auto-assignment', () => {
    const controller = readFileSync(join(__dirname, '../../src/controllers/dealDesk.controller.ts'), 'utf8');
    expect(controller).toMatch(/financeManagerIfEmpty\(deal, actor\)/);
    expect(controller).toMatch(/reason: 'picked_up'/);
    expect(controller).toMatch(/markSigned: \(isMyFi \|\| roles\.isManager \|\| roles\.isFm\)/);

    const take = readFileSync(join(__dirname, '../../src/services/dealDesk/takeSalesperson.ts'), 'utf8');
    expect(take).toMatch(/financeManagerIfEmpty\(existing, actor\)/);
    expect(take).toMatch(/reason: 'claimed_salesperson'/);

    const queue = readFileSync(join(__dirname, '../../src/services/dealDesk/queue.ts'), 'utf8');
    expect(queue).toMatch(/ensureFinanceManagerForSigned/);
    expect(queue).toMatch(/reason: 'signed'/);
  });
});
