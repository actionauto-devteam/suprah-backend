import { readFileSync } from 'fs';
import { join } from 'path';
import { rolesFor } from '../../src/services/dealDesk/access';

const read = (rel: string) => readFileSync(join(__dirname, '../../src', rel), 'utf8');
const actor = { id: 'u1', name: 'Rep', role: 'employee', orgId: 'o1' } as any;

describe('showDeskOwner setting', () => {
  test('defaults off when the setting is missing or false, on only when true', () => {
    expect(rolesFor(actor, {} as any).showDeskOwner).toBe(false);
    expect(rolesFor(actor, { showDeskOwner: false } as any).showDeskOwner).toBe(false);
    expect(rolesFor(actor, { showDeskOwner: true } as any).showDeskOwner).toBe(true);
  });

  test('settings model stores it, default off, and settings + bootstrap expose it', () => {
    expect(read('models/DealDeskSupport.model.ts')).toContain('showDeskOwner: { type: Boolean, default: false }');
    const c = read('controllers/dealDesk.controller.ts');
    expect(c).toContain('showDeskOwner: z.boolean(),');
    expect(c).toContain('showDeskOwner: settings.showDeskOwner === true,');
  });

  test('isDeskFor also accepts the deal Finance Manager while the desk owner is hidden', () => {
    const c = read('controllers/dealDesk.controller.ts');
    expect(c).toContain("return roles.showDeskOwner !== true && !!deal.financeManager?.id && String(deal.financeManager.id) === actor.id;");
  });

  test('My deals, member filter and Needs me key off the Finance Manager while hidden', () => {
    const c = read('controllers/dealDesk.controller.ts');
    expect(c).toContain("const deskKey = deskOwnerShown ? 'reviewer.id' : 'financeManager.id';");
    expect(c).toContain("'offered'] }, [deskKey]: me });");
    expect(c).not.toContain("'offered'] }, 'reviewer.id': me });");
  });
});
