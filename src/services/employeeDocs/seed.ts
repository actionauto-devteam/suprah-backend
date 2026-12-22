import { Types } from 'mongoose';
import EmployeeDocumentTemplate from '../../models/EmployeeDocumentTemplate.model';
import { readBundledEmployeeDoc } from './assets';
import { BUILTIN_TEMPLATES } from './builtinCatalog';
import { labelExtractedFields } from './labeling';
import { extractPdfFields } from './pdfExtract';
import { putEmployeeDocFile, sha256Hex } from './storage';

export async function seedDefaultTemplates(organizationId: string, createdBy?: string) {
  const created = [];
  const existing = [];

  for (const spec of BUILTIN_TEMPLATES) {
    const found = await EmployeeDocumentTemplate.findOne({ organizationId, slug: spec.slug });
    if (found) {
      existing.push(found);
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
    const storageKey = await putEmployeeDocFile(organizationId, 'templates', spec.slug, {
      buffer: bytes,
      originalname: spec.filename,
      mimetype: 'application/pdf',
    });

    const template = await EmployeeDocumentTemplate.create({
      organizationId,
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
  const count = await EmployeeDocumentTemplate.countDocuments({ organizationId });
  if (count === 0) return seedDefaultTemplates(organizationId, createdBy);
  return { created: [], existing: [], templates: await EmployeeDocumentTemplate.find({ organizationId }).sort({ title: 1 }) };
}
