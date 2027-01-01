import seed from './aloizaChecklistSeed.json';
import { OnboardingChecklistTemplateItem } from '../../models/OnboardingChecklistTemplate.model';

export type ChecklistSectionId =
  | 'general'
  | 'sales'
  | 'finance'
  | 'recon'
  | 'online'
  | 'marketing'
  | 'accounting'
  | 'management';

export interface ChecklistSeedItem {
  id: string;
  title: string;
  description?: string;
  owner?: string | null;
  system?: string;
  provenance?: 'found' | 'inferred';
  review?: string;
  condition?: string;
}

export interface ChecklistSeedSection {
  id: ChecklistSectionId;
  title: string;
  description?: string;
  items: ChecklistSeedItem[];
}

interface DepartmentMappingRule {
  departments: string[];
  sections: ChecklistSectionId[];
  description?: string;
}

export const CHECKLIST_SEED = seed as {
  title: string;
  provenanceDefinitions: Record<string, string>;
  sections: ChecklistSeedSection[];
  software: Array<{ name: string; status: string; note: string }>;
  departmentMapping?: {
    rules?: DepartmentMappingRule[];
    locationRules?: Record<string, string>;
  };
  locationRules?: Record<string, string>;
};

export const CHECKLIST_SECTION_IDS = CHECKLIST_SEED.sections.map((section) => section.id);

export function normalizeOwner(owner?: string | null): string | null {
  if (!owner) return null;
  const text = String(owner).trim();
  if (!text) return null;
  if (/aloiza|hr/i.test(text)) return 'aloiza/hr';
  if (/^manager$/i.test(text)) return 'manager';
  if (/^it$/i.test(text)) return 'it';
  if (/^employee$/i.test(text)) return 'employee';
  return text;
}

export function seedItemsForSection(sectionId: string): OnboardingChecklistTemplateItem[] {
  const section = CHECKLIST_SEED.sections.find((item) => item.id === sectionId);
  if (!section) return [];
  return section.items.map((item) => ({
    id: item.id,
    label: item.title,
    title: item.title,
    description: item.description,
    owner: normalizeOwner(item.owner),
    system: item.system,
    provenance: item.provenance === 'inferred' ? 'inferred' : 'found',
    needsReview: item.provenance === 'inferred' || Boolean(item.review),
    review: item.review,
    condition: item.condition,
    sectionId: section.id,
    placeholder: false,
  }));
}

function normalizeDepartment(value?: string | null): string {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ');
}

function ruleMatches(department: string, ruleDepartment: string): boolean {
  const needle = normalizeDepartment(ruleDepartment);
  if (!department || !needle) return false;
  if (department === needle) return true;
  return new RegExp(`\\b${needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(department);
}

export function mapDepartmentToSections(params: {
  department?: string | null;
  role?: string | null;
  payrollLocation?: string | null;
  workLocationName?: string | null;
}): ChecklistSectionId[] {
  const department = normalizeDepartment(params.department);
  const rules = [...(CHECKLIST_SEED.departmentMapping?.rules || [])]
    .sort((a, b) => Math.max(...b.departments.map((item) => item.length)) - Math.max(...a.departments.map((item) => item.length)));
  const sections = new Set<ChecklistSectionId>(['general']);
  let matched = false;
  for (const rule of rules) {
    if (rule.departments.some((item) => ruleMatches(department, item))) {
      for (const section of rule.sections) sections.add(section);
      matched = true;
      if (rule.departments.some((item) => normalizeDepartment(item) === 'admin') && department === 'admin') break;
    }
  }
  if (!matched && (params.role === 'manager' || params.role === 'admin' || /\bmanagement\b/.test(department))) {
    sections.add('management');
  }
  if (checklistLocationKind(params) === 'online') sections.add('online');
  return CHECKLIST_SECTION_IDS.filter((id) => sections.has(id));
}

export type ChecklistLocationKind = 'utah' | 'online' | 'unknown';

export function checklistLocationKind(params: {
  department?: string | null;
  payrollLocation?: string | null;
  workLocationName?: string | null;
}): ChecklistLocationKind {
  const text = `${params.department || ''} ${params.workLocationName || ''}`.toLowerCase();
  if (String(params.payrollLocation || '') === 'Philippines' || /\b(online|remote|philippines)\b/.test(text)) return 'online';
  if (/\b(orem|lehi)\b/.test(text) || String(params.payrollLocation || '') === 'Utah') return 'utah';
  return 'unknown';
}

export function checklistItemApplies(condition: string | undefined, locationKind: ChecklistLocationKind): boolean {
  const text = String(condition || '').toLowerCase();
  if (!text) return true;
  if (text.includes('location:utah')) return locationKind === 'utah';
  if (text.includes('location:online')) return locationKind === 'online';
  return true;
}
