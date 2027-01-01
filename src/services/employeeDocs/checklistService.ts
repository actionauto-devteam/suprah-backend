import mongoose from 'mongoose';
import { ICrmUser } from '../../models/CrmUser.model';
import EmployeeOnboardingChecklist from '../../models/EmployeeOnboardingChecklist.model';
import OnboardingChecklistTemplate from '../../models/OnboardingChecklistTemplate.model';
import { ApiError } from '../../utils/ApiError';
import { requireHrManagerOrAdmin } from './access';
import { CHECKLIST_SEED, normalizeOwner } from './checklistCatalog';
import { ensureChecklistCatalog } from './onboardingCompletion';
import { dealershipScopeFilter, resolveDealershipScope } from './scope';

function serializeChecklist(checklist: InstanceType<typeof EmployeeOnboardingChecklist>) {
  return {
    id: String(checklist._id),
    assignmentId: String(checklist.assignmentId),
    employeeId: checklist.employeeId ? String(checklist.employeeId) : undefined,
    employeeName: checklist.employeeName,
    department: checklist.department,
    sections: checklist.sections || [],
    coordinatorId: checklist.coordinatorId ? String(checklist.coordinatorId) : undefined,
    coordinatorName: checklist.coordinatorName,
    status: checklist.status,
    items: checklist.items,
    reviewItemCount: (checklist.items || []).filter((item) => item.needsReview).length,
    createdAt: checklist.createdAt,
    updatedAt: checklist.updatedAt,
  };
}

function serializeTemplate(template: InstanceType<typeof OnboardingChecklistTemplate>) {
  return {
    id: String(template._id),
    department: template.department,
    sectionId: template.department,
    title: template.title,
    description: template.description,
    items: template.items,
    placeholder: false,
  };
}

export async function listChecklistTemplates(user: ICrmUser) {
  const actor = await requireHrManagerOrAdmin(user);
  const templates = await ensureChecklistCatalog(String(actor.organizationId));
  return {
    title: CHECKLIST_SEED.title,
    provenanceDefinitions: CHECKLIST_SEED.provenanceDefinitions,
    software: CHECKLIST_SEED.software,
    templates: templates.map(serializeTemplate),
  };
}

export async function upsertChecklistTemplate(user: ICrmUser, body: Record<string, any>) {
  const actor = await requireHrManagerOrAdmin(user);
  const department = String(body.department || body.sectionId || 'general').trim().toLowerCase() || 'general';
  const items = Array.isArray(body.items) ? body.items : [];
  const cleaned = items.map((item: any, index: number) => {
    const title = String(item.title || item.label || '').trim();
    const provenance = item.provenance === 'inferred' ? 'inferred' : (item.provenance === 'found' ? 'found' : undefined);
    return {
      id: String(item.id || `item-${index + 1}`),
      label: title,
      title,
      description: item.description ? String(item.description) : undefined,
      owner: normalizeOwner(item.owner),
      system: item.system ? String(item.system) : undefined,
      provenance,
      needsReview: item.needsReview === true || provenance === 'inferred' || Boolean(item.review),
      review: item.review ? String(item.review) : undefined,
      condition: item.condition ? String(item.condition) : undefined,
      sectionId: String(item.sectionId || department),
      placeholder: false,
    };
  }).filter((item: { title: string }) => item.title);
  if (!cleaned.length) throw new ApiError(400, 'Add at least one checklist item.');
  const template = await OnboardingChecklistTemplate.findOneAndUpdate(
    { organizationId: actor.organizationId, department },
    {
      $set: {
        dealershipId: actor.organizationId,
        title: String(body.title || `${department} onboarding checklist`).trim(),
        description: typeof body.description === 'string' ? body.description : undefined,
        items: cleaned,
        updatedBy: actor._id,
      },
    },
    { upsert: true, new: true },
  );
  return serializeTemplate(template);
}

export async function listOnboardingChecklists(user: ICrmUser, query: Record<string, any>) {
  const actor = await requireHrManagerOrAdmin(user);
  const scope = await resolveDealershipScope(String(actor.organizationId));
  const filter: Record<string, unknown> = { ...dealershipScopeFilter(scope) };
  if (query.status === 'open' || query.status === 'completed') filter.status = query.status;
  const employeeId = Array.isArray(query.employeeId) ? query.employeeId[0] : query.employeeId;
  if (employeeId != null && String(employeeId).trim()) {
    if (!mongoose.isValidObjectId(String(employeeId))) {
      throw new ApiError(400, 'employeeId must be a valid employee id.');
    }
    filter.employeeId = new mongoose.Types.ObjectId(String(employeeId));
  }
  const checklists = await EmployeeOnboardingChecklist.find(filter).sort({ createdAt: -1 }).limit(200);
  return checklists.map(serializeChecklist);
}

export async function getOnboardingChecklist(user: ICrmUser, id: string) {
  const actor = await requireHrManagerOrAdmin(user);
  if (!mongoose.isValidObjectId(id)) throw new ApiError(404, 'Checklist not found');
  const checklist = await EmployeeOnboardingChecklist.findOne({ _id: id, organizationId: actor.organizationId });
  if (!checklist) throw new ApiError(404, 'Checklist not found');
  return serializeChecklist(checklist);
}

export async function updateChecklistItem(user: ICrmUser, id: string, itemId: string, body: Record<string, any>) {
  const actor = await requireHrManagerOrAdmin(user);
  const checklist = await EmployeeOnboardingChecklist.findOne({ _id: id, organizationId: actor.organizationId });
  if (!checklist) throw new ApiError(404, 'Checklist not found');
  const item = checklist.items.find((entry) => entry.id === itemId);
  if (!item) throw new ApiError(404, 'Checklist item not found');
  const done = body.done === true || body.done === 'true';
  item.done = done;
  item.doneAt = done ? new Date() : undefined;
  item.doneBy = done ? actor._id : undefined;
  item.doneByName = done ? actor.fullName : undefined;
  checklist.status = checklist.items.every((entry) => entry.done) ? 'completed' : 'open';
  checklist.markModified('items');
  await checklist.save();
  return serializeChecklist(checklist);
}
