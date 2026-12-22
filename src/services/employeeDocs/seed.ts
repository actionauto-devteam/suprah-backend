import { Types } from 'mongoose';
import EmployeeDocumentTemplate from '../../models/EmployeeDocumentTemplate.model';
import { readBundledEmployeeDoc } from './assets';
import { BUILTIN_TEMPLATES } from './builtinCatalog';
import { labelExtractedFields } from './labeling';
import { extractPdfFields } from './pdfExtract';
import { backfillTemplateScope, dealershipScopeFilter, resolveDealershipScope } from './scope';
import { putEmployeeDocAtKey, sha256Hex, templatePdfKey } from './storage';

export async function seedDefaultTemplates(organizationId: string, createdBy?: string) {
  const created = [];
  const existing = [];
  const scope = await resolveDealershipScope(organizationId);

  for (const spec of BUILTIN_TEMPLATES) {
    const found = await EmployeeDocumentTemplate.findOne({ ...dealershipScopeFilter(scope), slug: spec.slug });
    if (found) {
      existing.push(await backfillTemplateScope(found, scope));
      continue;
    }

    const bytes = readBundledEmployeeDoc(spec.filename);
    const digest = sha256Hex(bytes);
    if (digest !== spec.sha256) {
      throw new Error(`Bundled PDF hash mismatch for ${spec.filename}`);
    }
    const extracted = await extractPdfFields(bytes);
    const fields = labelExtractedFields(extracted.fields, {
      slug: spec.slug,
      policySections: spec.policySections,
      builtIn: true,
    });
    const templateId = new Types.ObjectId();
    const storageKey = await putEmployeeDocAtKey(templatePdfKey(scope, String(templateId)), {
      buffer: bytes,
      originalname: `${templateId}.pdf`,
      mimetype: 'application/pdf',
    });

    const template = await EmployeeDocumentTemplate.create({
      _id: templateId,
      organizationId: scope.organizationId,
      dealershipId: scope.dealershipId,
      ownerId: scope.ownerId,
      defaultReviewerIds: [],
      title: spec.title,
      slug: spec.slug,
      description: spec.description,
      category: spec.category,
      targetAudience: spec.targetAudience,
      requiresCountersign: spec.requiresCountersign,
      version: 1,
      isActive: true,
      isBuiltIn: true,
      pageCount: extracted.pageCount,
      storageKey,
      sha256: digest,
      createdBy: createdBy && Types.ObjectId.isValid(createdBy) ? createdBy : undefined,
      fields,
      policySections: spec.policySections,
    });
    created.push(template);
  }

  return { created, existing, templates: [...existing, ...created] };
}

export async function ensureDefaultTemplates(organizationId: string, createdBy?: string) {
  const scope = await resolveDealershipScope(organizationId);
  const count = await EmployeeDocumentTemplate.countDocuments(dealershipScopeFilter(scope));
  if (count === 0) return seedDefaultTemplates(organizationId, createdBy);
  const templates = await EmployeeDocumentTemplate.find(dealershipScopeFilter(scope)).sort({ title: 1 });
  for (const template of templates) await backfillTemplateScope(template, scope);
  return { created: [], existing: [], templates };
}
