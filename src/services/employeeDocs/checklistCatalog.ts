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

export const CHECKLIST_SEED = seed as {
  title: string;
  provenanceDefinitions: Record<string, string>;
  sections: ChecklistSeedSection[];
  software: Array<{ name: string; status: string; note: string }>;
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

export function mapDepartmentToSections(params: {
  department?: string | null;
  role?: string | null;
  payrollLocation?: string | null;
}): ChecklistSectionId[] {
  const text = String(params.department || '')
    .trim()
    .toLowerCase()
    .replace(/[_-]+/g, ' ');
  const sections = new Set<ChecklistSectionId>(['general']);

  const add = (id: ChecklistSectionId) => sections.add(id);

  if (/\b(sales|bdc|business development)\b/.test(text)) add('sales');
  if (/\b(finance|f ?& ?i|funding)\b/.test(text)) add('finance');
  if (/\b(recon|detail|service|porter|lot|shop|mechanic)\b/.test(text)) add('recon');
  if (/\b(online|remote|philippines)\b/.test(text) || String(params.payrollLocation || '') === 'Philippines') add('online');
  if (/\bmarketing\b/.test(text)) add('marketing');
  if (/\b(accounting|admin|bookkeep)/.test(text)) add('accounting');
  if (/\bmanagement\b/.test(text) || params.role === 'manager' || params.role === 'admin') add('management');
  if (/\bfinance\b/.test(text) && (params.role === 'manager' || /\bmanager\b/.test(text))) add('finance');

  return CHECKLIST_SECTION_IDS.filter((id) => sections.has(id));
}
