import {
  CHECKLIST_SEED,
  checklistItemApplies,
  checklistLocationKind,
  mapDepartmentToSections,
  seedItemsForSection,
} from '../../src/services/employeeDocs/checklistCatalog';

describe('onboarding checklist catalog', () => {
  it('seeds all 87 items and flags inferred items for HR review', () => {
    const items = CHECKLIST_SEED.sections.flatMap((section) => seedItemsForSection(section.id));
    expect(items).toHaveLength(87);
    expect(items.every((item) => item.title && item.label === item.title)).toBe(true);
    const inferred = items.filter((item) => item.provenance === 'inferred');
    expect(inferred.length).toBe(7);
    expect(inferred.every((item) => item.needsReview)).toBe(true);
    expect(items.find((item) => item.id === 'general-02')?.owner).toBe('aloiza/hr');
    expect(items.find((item) => item.id === 'general-01')?.owner).toBe('manager');
    expect(items.find((item) => item.id === 'general-27')?.owner).toBe('employee');
  });

  it('gives every hire the general section plus the mapped department section', () => {
    expect(mapDepartmentToSections({ department: 'Sales' })).toEqual(['general', 'sales']);
    expect(mapDepartmentToSections({ department: 'BDC' })).toEqual(['general', 'sales']);
    expect(mapDepartmentToSections({ department: 'Recon' })).toEqual(['general', 'recon']);
    expect(mapDepartmentToSections({ department: 'Detail' })).toEqual(['general', 'recon']);
    expect(mapDepartmentToSections({ department: 'Porter' })).toEqual(['general', 'recon']);
    expect(mapDepartmentToSections({ department: 'Service' })).toEqual(['general', 'recon']);
    expect(mapDepartmentToSections({ department: 'Admin' })).toEqual(['general', 'sales', 'finance', 'recon', 'online', 'marketing', 'accounting', 'management']);
    expect(mapDepartmentToSections({ department: 'Finance' })).toEqual(['general', 'finance']);
    expect(mapDepartmentToSections({ department: 'Finance manager' })).toEqual(['general', 'finance', 'management']);
    expect(mapDepartmentToSections({ department: 'Online Sales', payrollLocation: 'Philippines' })).toEqual(['general', 'sales', 'online']);
    expect(mapDepartmentToSections({ department: 'Sales', workLocationName: 'Lehi' })).toEqual(['general', 'sales']);
  });

  it('keeps unknown conditions and applies location conditions only to the matching hire', () => {
    expect(checklistItemApplies('US-based employees', 'utah')).toBe(true);
    expect(checklistItemApplies('location:utah', 'utah')).toBe(true);
    expect(checklistItemApplies('location:utah', 'online')).toBe(false);
    expect(checklistItemApplies('location:online', 'online')).toBe(true);
    expect(checklistLocationKind({ workLocationName: 'Orem', payrollLocation: 'Utah' })).toBe('utah');
    expect(checklistLocationKind({ department: 'Online Sales', payrollLocation: 'Philippines' })).toBe('online');
  });
});
