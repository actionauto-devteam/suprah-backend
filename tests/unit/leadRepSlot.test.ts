jest.mock('../../src/models/CrmUser.model', () => ({ __esModule: true, default: { find: jest.fn() } }));
jest.mock('../../src/models/User.model', () => ({ __esModule: true, default: { find: jest.fn() } }));

import mongoose from 'mongoose';
import CrmUser from '../../src/models/CrmUser.model';
import User from '../../src/models/User.model';
import {
  forgetRepSlots,
  isOnlineTeamDepartment,
  loadOnlineTeamUserIds,
  onlineTeamUserIds,
  repSlotForUser,
  repSlotOfDepartment,
} from '../../src/utils/leadRepSlot';

const crmFind = CrmUser.find as unknown as jest.Mock;
const userFind = User.find as unknown as jest.Mock;
const rows = (list: unknown[]) => ({ select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue(list) }) });
const newId = () => new mongoose.Types.ObjectId().toHexString();

const orgId = newId();
const online = newId();
const onlineByLabel = newId();
const staleCopy = newId();
const copyOnly = newId();
const sales = newId();
const noDepartment = newId();

function seedTeam() {
  crmFind.mockImplementation(() => rows([
    { email: 'online@example.test', department: 'OnlineTeam' },
    { email: 'label@example.test', department: 'Online Team' },
    { email: 'stale@example.test', department: 'SalesAndFinance' },
    { email: 'sales@example.test', department: 'Recon' },
    { email: 'blank@example.test', department: null },
  ]));
  userFind.mockImplementation(() => rows([
    { _id: online, email: 'Online@Example.test' },
    { _id: onlineByLabel, email: 'label@example.test', personalInfo: { department: 'SalesAndFinance' } },
    { _id: staleCopy, email: 'stale@example.test', personalInfo: { department: 'OnlineTeam' } },
    { _id: copyOnly, email: 'copy@example.test', personalInfo: { department: 'Online Team' } },
    { _id: sales, email: 'sales@example.test' },
    { _id: noDepartment, email: 'blank@example.test' },
  ]));
}

beforeEach(() => {
  jest.clearAllMocks();
  forgetRepSlots();
  seedTeam();
});

describe('Phase 129 rep spot from the department', () => {
  it('only the Online Team key or label counts as the online spot', () => {
    for (const value of ['OnlineTeam', 'Online Team', 'online team', 'ONLINE-TEAM']) expect(isOnlineTeamDepartment(value)).toBe(true);
    for (const value of ['SalesAndFinance', 'Recon', 'Accounting', 'ProspectsTeam', 'Online', 'OnlineTeamLead', '', undefined, null]) {
      expect(isOnlineTeamDepartment(value)).toBe(false);
    }
    expect(repSlotOfDepartment('OnlineTeam')).toBe('online');
    expect(repSlotOfDepartment('Online Team')).toBe('online');
    expect(repSlotOfDepartment('Recon')).toBe('sales');
    expect(repSlotOfDepartment(undefined)).toBe('sales');
  });

  it('the CRM account department wins, and the main account copy is used only when the CRM account has none', async () => {
    const ids = await loadOnlineTeamUserIds(orgId);
    expect([...ids].sort()).toEqual([online, onlineByLabel, copyOnly].sort());
    expect(ids.has(staleCopy)).toBe(false);
    expect(ids.has(sales)).toBe(false);
    expect(ids.has(noDepartment)).toBe(false);
  });

  it('active staff by default, inactive members too when asked', async () => {
    await loadOnlineTeamUserIds(orgId);
    expect(userFind.mock.calls[0][0]).toEqual(expect.objectContaining({ isActive: { $ne: false } }));
    await loadOnlineTeamUserIds(orgId, { includeInactive: true });
    expect(userFind.mock.calls[1][0]).not.toHaveProperty('isActive');
    expect(userFind.mock.calls[1][0]).toEqual(expect.objectContaining({ role: { $in: ['employee', 'admin', 'super_admin'] } }));
  });

  it('a bad organization id reads nothing', async () => {
    expect((await loadOnlineTeamUserIds('not-an-id')).size).toBe(0);
    expect(crmFind).not.toHaveBeenCalled();
    expect(userFind).not.toHaveBeenCalled();
  });

  it('remembers each organization for a short time and forgets it on request', async () => {
    expect(await repSlotForUser(orgId, online)).toBe('online');
    expect(await repSlotForUser(orgId, new mongoose.Types.ObjectId(sales))).toBe('sales');
    expect(await repSlotForUser(orgId, { _id: copyOnly })).toBe('online');
    expect(await repSlotForUser(orgId, null)).toBe('sales');
    expect(await repSlotForUser(orgId, 'bad')).toBe('sales');
    expect(crmFind).toHaveBeenCalledTimes(1);
    expect(userFind).toHaveBeenCalledTimes(1);

    const copy = await onlineTeamUserIds(orgId);
    copy.add(sales);
    expect(await repSlotForUser(orgId, sales)).toBe('sales');

    crmFind.mockImplementation(() => rows([{ email: 'sales@example.test', department: 'OnlineTeam' }]));
    expect(await repSlotForUser(orgId, sales)).toBe('sales');
    forgetRepSlots(orgId);
    expect(await repSlotForUser(orgId, sales)).toBe('online');
    expect(await repSlotForUser(orgId, online)).toBe('sales');
    expect(crmFind).toHaveBeenCalledTimes(2);
  });

  it('a department change during a lookup is not kept in memory', async () => {
    let finish: (value: unknown[]) => void = () => undefined;
    crmFind.mockImplementationOnce(() => ({ select: () => ({ lean: () => new Promise((resolve) => { finish = resolve; }) }) }));
    const pending = onlineTeamUserIds(orgId);
    forgetRepSlots(orgId);
    finish([]);
    await pending;
    await onlineTeamUserIds(orgId);
    expect(crmFind).toHaveBeenCalledTimes(2);
  });

  it('keeps organizations apart', async () => {
    const otherOrg = newId();
    await onlineTeamUserIds(orgId);
    userFind.mockImplementation(() => rows([]));
    expect((await onlineTeamUserIds(otherOrg)).size).toBe(0);
    expect(await repSlotForUser(orgId, online)).toBe('online');
    expect(crmFind).toHaveBeenCalledTimes(2);
  });
});
