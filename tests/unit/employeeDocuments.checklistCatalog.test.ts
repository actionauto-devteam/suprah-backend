import {
  CHECKLIST_SEED,
  mapDepartmentToSections,
  seedItemsForSection,
} from '../../src/services/employeeDocs/checklistCatalog';

describe('onboarding checklist catalog', () => {
  it('seeds all 80 items and flags inferred items for HR review', () => {
    const items = CHECKLIST_SEED.sections.flatMap((section) => seedItemsForSection(section.id));
    expect(items).toHaveLength(80);
    expect(items.every((item) => item.title && item.label === item.title)).toBe(true);
    const inferred = items.filter((item) => item.provenance === 'inferred');
    expect(inferred.length).toBe(10);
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
    expect(mapDepartmentToSections({ department: 'Admin' })).toEqual(['general', 'accounting']);
    expect(mapDepartmentToSections({ department: 'Finance', role: 'manager' })).toEqual(['general', 'finance', 'management']);
    expect(mapDepartmentToSections({ department: 'Online Sales', payrollLocation: 'Philippines' })).toEqual(['general', 'sales', 'online']);
  });
});
