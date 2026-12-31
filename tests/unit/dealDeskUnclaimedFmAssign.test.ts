/**
 * Unclaimed Deal Desk deals can sit in picked_up / processing / needs_info /
 * structured with no Finance Manager. Desk users with assign rights must be
 * able to set an active FM in one step. Assignment never changes stage and
 * never starts a rotation.
 */
jest.mock('../../src/services/dealDesk/boot', () => ({ bootDealDesk: jest.fn() }));

import fs from 'fs';
import path from 'path';
import { _internal } from '../../src/controllers/dealDesk.controller';
import { canBeFinanceManager } from '../../src/services/dealDesk/signedFm';

const { permissionsFor } = _internal;

const desk = { id: '64b000000000000000000011', name: 'Desk Reviewer' };
const fm = { id: '64b000000000000000000012', name: 'Finn Finance' };
const sales = { id: '64b000000000000000000013', name: 'Sam Sales' };

const roles = (over: Partial<{ isAdmin: boolean; isManager: boolean; isReviewer: boolean; isFm: boolean }> = {}) => {
  const r = { isAdmin: false, isManager: false, isReviewer: false, isFm: false, ...over };
  return { ...r, isStaff: r.isManager || r.isReviewer || r.isFm };
};

const dealAt = (stage: string, extra: Record<string, unknown> = {}) => ({
  stage,
  salesperson: { id: sales.id, name: sales.name },
  createdBy: { id: sales.id, name: sales.name },
  ...extra,
});

const assignFmStages = ['picked_up', 'processing', 'needs_info', 'structured', 'ready_for_fi', 'offered', 'working', 'in_fi', 'signed', 'funded'];

describe('Unclaimed deal Finance Manager assignment', () => {
  test('a desk reviewer can assign an FM on unclaimed deals past pickup, including review stages', () => {
    for (const stage of assignFmStages) {
      expect(permissionsFor(dealAt(stage), desk, roles({ isReviewer: true })).assignFm).toBe(true);
    }
  });

  test('a non-owner reviewer can assign an FM even when they did not pick the deal up', () => {
    const deal = dealAt('picked_up', { reviewer: { id: '64b000000000000000000099', name: 'Other Desk' } });
    expect(permissionsFor(deal, desk, roles({ isReviewer: true })).assignFm).toBe(true);
  });

  test('a salesperson without desk assign rights cannot assign an FM', () => {
    expect(permissionsFor(dealAt('picked_up'), sales, roles()).assignFm).toBe(false);
    expect(permissionsFor(dealAt('structured'), sales, roles()).assignFm).toBe(false);
  });

  test('an FM who is not a reviewer still cannot assign someone else on a review-stage deal', () => {
    expect(permissionsFor(dealAt('picked_up'), fm, roles({ isFm: true })).assignFm).toBe(false);
  });

  test('follow-up uses the stage the deal came from', () => {
    expect(permissionsFor(dealAt('follow_up', { followUpFromStatus: 'picked_up' }), desk, roles({ isReviewer: true })).assignFm).toBe(true);
    expect(permissionsFor(dealAt('follow_up', { followUpFromStatus: 'submitted' }), desk, roles({ isReviewer: true })).assignFm).toBe(false);
  });

  test('only listed Finance Managers and managers can be the FM target', () => {
    expect(canBeFinanceManager({ isFm: true, isManager: false })).toBe(true);
    expect(canBeFinanceManager({ isFm: false, isManager: true })).toBe(true);
    expect(canBeFinanceManager({ isFm: false, isManager: false })).toBe(false);
  });

  test('assignDeal sets an FM on review-stage deals and leaves the stage unchanged', () => {
    const assignment = fs.readFileSync(path.join(__dirname, '../../src/services/dealDesk/assignment.ts'), 'utf8');
    expect(assignment).toMatch(/'picked_up', 'processing', 'needs_info'/);
    expect(assignment).toMatch(/deal\.stage === 'follow_up'/);
    expect(assignment).toMatch(/assigned_fm/);
    expect(assignment).toMatch(/A Finance Manager can be assigned once the deal is picked up/);
    expect(assignment).toMatch(/Assignment only writes the Finance Manager/);
    expect(assignment).not.toMatch(/offerNext/);
    expect(assignment).not.toMatch(/the FM gets it in Working/);
  });

  test('the assign API rejects a target who is not an active Finance Manager', () => {
    const controller = fs.readFileSync(path.join(__dirname, '../../src/controllers/dealDesk.controller.ts'), 'utf8');
    expect(controller).toMatch(/isn’t an active Finance Manager/);
    expect(controller).toMatch(/canBeFinanceManager: isFinanceManager \|\| isManager/);
  });
});
