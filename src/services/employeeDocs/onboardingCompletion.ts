import mongoose from 'mongoose';
import CrmUser from '../../models/CrmUser.model';
import EmployeeDocumentAssignment, { IEmployeeDocumentAssignment } from '../../models/EmployeeDocumentAssignment.model';
import EmployeeOnboardingChecklist from '../../models/EmployeeOnboardingChecklist.model';
import EmployeePersonnelRecord from '../../models/EmployeePersonnelRecord.model';
import OnboardingChecklistTemplate from '../../models/OnboardingChecklistTemplate.model';
import {
  CHECKLIST_SEED,
  CHECKLIST_SECTION_IDS,
  checklistItemApplies,
  checklistLocationKind,
  mapDepartmentToSections,
  seedItemsForSection,
} from './checklistCatalog';
import { notifyEmployeeDocument } from './notify';

function departmentKey(value?: string | null): string {
  const text = String(value || '').trim().toLowerCase();
  return text || 'general';
}

export async function ensureChecklistSection(organizationId: string, sectionId: string) {
  const existing = await OnboardingChecklistTemplate.findOne({ organizationId, department: sectionId });
  if (existing?.updatedBy) return existing;
  if (existing) {
    const section = CHECKLIST_SEED.sections.find((item) => item.id === sectionId);
    existing.title = section?.title || existing.title;
    existing.description = section?.description;
    existing.items = seedItemsForSection(sectionId);
    await existing.save();
    return existing;
  }
  const section = CHECKLIST_SEED.sections.find((item) => item.id === sectionId);
  return OnboardingChecklistTemplate.create({
    organizationId,
    dealershipId: organizationId,
    department: sectionId,
    title: section?.title || sectionId,
    description: section?.description,
    items: seedItemsForSection(sectionId),
  });
}

export async function ensureChecklistCatalog(organizationId: string) {
  const templates = [];
  for (const sectionId of CHECKLIST_SECTION_IDS) {
    templates.push(await ensureChecklistSection(organizationId, sectionId));
  }
  return templates;
}

async function findOnboardingCoordinator(organizationId: string) {
  const named = await CrmUser.findOne({
    organizationId,
    isActive: true,
    isOffboarded: { $ne: true },
    fullName: { $regex: /aloiza/i },
  }).select('_id fullName');
  if (named) return named;
  return CrmUser.findOne({
    organizationId,
    isActive: true,
    role: 'admin',
    isOffboarded: { $ne: true },
  }).select('_id fullName');
}

function departmentFromAssignment(assignment: IEmployeeDocumentAssignment): string {
  const values = assignment.fieldValues || {};
  for (const [key, value] of Object.entries(values)) {
    if (/department|role/i.test(key) && typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

export async function startOnboardingChecklist(assignment: IEmployeeDocumentAssignment) {
  if (!['awaiting_i9_section2', 'completed'].includes(assignment.status)) return null;
  return writeChecklistAndMaybeFile(assignment, assignment.status === 'completed');
}

export async function fileCompletedPacket(assignment: IEmployeeDocumentAssignment) {
  if (assignment.status !== 'completed') return null;
  return writeChecklistAndMaybeFile(assignment, true);
}

async function writeChecklistAndMaybeFile(assignment: IEmployeeDocumentAssignment, filePacket: boolean) {
  if (!filePacket && assignment.onboardingChecklistId) {
    return { record: null, checklist: await EmployeeOnboardingChecklist.findById(assignment.onboardingChecklistId) };
  }
  const record = filePacket ? await EmployeePersonnelRecord.findOneAndUpdate(
    { assignmentId: assignment._id },
    {
      $set: {
        organizationId: assignment.organizationId,
        dealershipId: assignment.dealershipId || assignment.organizationId,
        employeeId: assignment.employeeId,
        employeeName: assignment.recipientName || assignment.employeeName,
        licenseEncrypted: assignment.licenseEncrypted,
        licenseImageStorageKey: assignment.licenseImageStorageKey,
        licenseImageContentType: assignment.licenseImageContentType,
        licenseEntryMethod: assignment.licenseEntryMethod,
        signedPacketStorageKey: assignment.signedPdfStorageKey,
        signedPacketSha256: assignment.signedPdfSha256,
        filedAt: new Date(),
      },
    },
    { upsert: true, new: true },
  ) : null;

  const employee = assignment.employeeId
    ? await CrmUser.findById(assignment.employeeId).select('department role payrollLocation')
    : null;
  const department = employee?.department || departmentFromAssignment(assignment);
  const sections = mapDepartmentToSections({
    department,
    role: employee?.role,
    payrollLocation: employee?.payrollLocation,
    workLocationName: assignment.workLocationName,
  });
  await ensureChecklistCatalog(String(assignment.organizationId));
  const templates = await OnboardingChecklistTemplate.find({
    organizationId: assignment.organizationId,
    department: { $in: sections },
  });
  const bySection = new Map(templates.map((template) => [template.department, template]));
  const locationKind = checklistLocationKind({
    department,
    payrollLocation: employee?.payrollLocation,
    workLocationName: assignment.workLocationName,
  });
  const items = sections.flatMap((sectionId) => (bySection.get(sectionId)?.items || [])
    .filter((item) => checklistItemApplies(item.condition, locationKind))
    .map((item) => ({
      id: item.id,
      label: item.title || item.label,
      title: item.title || item.label,
      description: item.description,
      owner: item.owner ?? null,
      system: item.system,
      provenance: item.provenance,
      needsReview: item.needsReview === true || item.provenance === 'inferred',
      review: item.review,
      condition: item.condition,
      sectionId: item.sectionId || sectionId,
      dueDate: item.id === 'i9-section2' ? assignment.i9Section2DueDate : undefined,
      placeholder: false,
      done: false,
    })));
  if (assignment.status === 'awaiting_i9_section2' || assignment.i9Section2DueDate) {
    items.push({
      id: 'i9-section2',
      label: 'Complete I-9 Section 2',
      title: 'Complete I-9 Section 2',
      description: assignment.i9Section2DueDate
        ? `Examine work-authorization documents and complete Section 2 by ${assignment.i9Section2DueDate.toISOString().slice(0, 10)}.`
        : 'Examine work-authorization documents and complete Section 2.',
      owner: 'aloiza/hr',
      system: 'Suprah',
      provenance: 'found',
      needsReview: false,
      review: undefined,
      condition: undefined,
      sectionId: 'general',
      dueDate: assignment.i9Section2DueDate,
      placeholder: false,
      done: Boolean(assignment.i9Section2),
    });
  }

  const coordinator = await findOnboardingCoordinator(String(assignment.organizationId));
  const checklist = await EmployeeOnboardingChecklist.findOneAndUpdate(
    { assignmentId: assignment._id },
    {
      $setOnInsert: {
        organizationId: assignment.organizationId,
        dealershipId: assignment.dealershipId || assignment.organizationId,
        employeeId: assignment.employeeId,
        assignmentId: assignment._id,
        personnelRecordId: record?._id,
        employeeName: assignment.recipientName || assignment.employeeName,
        department: departmentKey(department),
        sections,
        coordinatorId: coordinator?._id,
        coordinatorName: coordinator?.fullName,
        status: 'open',
        items,
      },
    },
    { upsert: true, new: true },
  );
  if (filePacket && record && !checklist.personnelRecordId) {
    checklist.personnelRecordId = record._id;
    await checklist.save();
  }

  if (record?.filedAt) assignment.employeeFileFiledAt = record.filedAt;
  assignment.onboardingChecklistId = checklist._id as mongoose.Types.ObjectId;
  await assignment.save();

  if (assignment.i9Section2 && checklist.items?.some((item) => item.id === 'i9-section2' && !item.done)) {
    const sectionItem = checklist.items.find((item) => item.id === 'i9-section2');
    if (sectionItem) {
      sectionItem.done = true;
      sectionItem.doneAt = new Date();
      checklist.markModified('items');
      await checklist.save();
    }
  }

  if (coordinator?._id) {
    await notifyEmployeeDocument(
      String(coordinator._id),
      String(assignment.organizationId),
      'employee_onboarding_checklist',
      'Onboarding checklist ready',
      `Start the onboarding checklist for ${assignment.recipientName || assignment.employeeName}.`,
      String(assignment._id),
    );
  }
  return { record, checklist };
}

export function assignmentRequiresApproval(
  assignment: IEmployeeDocumentAssignment,
  templateRequiresCountersign?: boolean,
): boolean {
  if (typeof assignment.requiresCountersign === 'boolean') return assignment.requiresCountersign;
  return Boolean(templateRequiresCountersign);
}
