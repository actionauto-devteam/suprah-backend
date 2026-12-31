import { Request, Response } from 'express';
import { asyncHandler } from '../utils/asyncHandler';
import { ApiError } from '../utils/ApiError';
import * as docs from '../services/employeeDocs/service';

function actor(req: Request) {
  if (!req.crmUser) throw new ApiError(401, 'CRM authentication required. Please log in.');
  return req.crmUser;
}

export const listTemplates = asyncHandler(async (req: Request, res: Response) => {
  const templates = await docs.listTemplates(actor(req));
  res.json({ success: true, data: { templates } });
});

export const createTemplate = asyncHandler(async (req: Request, res: Response) => {
  const template = await docs.createTemplate(actor(req), req.file, req.body || {});
  res.status(201).json({ success: true, data: { template } });
});

export const updateTemplate = asyncHandler(async (req: Request, res: Response) => {
  const template = await docs.updateTemplate(actor(req), req.params.id, req.body || {});
  res.json({ success: true, data: { template } });
});

export const deleteTemplate = asyncHandler(async (req: Request, res: Response) => {
  const template = await docs.archiveTemplate(actor(req), req.params.id);
  res.json({ success: true, data: { template } });
});

export const streamTemplatePdf = asyncHandler(async (req: Request, res: Response) => {
  const { stream, contentType, template } = await docs.streamTemplatePdf(actor(req), req.params.id);
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `inline; filename="${template.slug}.pdf"`);
  if (contentType && contentType !== 'application/pdf') res.setHeader('Content-Type', 'application/pdf');
  stream.pipe(res);
});

export const seedDefaults = asyncHandler(async (req: Request, res: Response) => {
  const data = await docs.seedTemplates(actor(req));
  res.json({ success: true, data });
});

export const listAssignments = asyncHandler(async (req: Request, res: Response) => {
  const data = await docs.listAssignments(actor(req), req.query as Record<string, any>);
  res.json({ success: true, data });
});

export const createAssignments = asyncHandler(async (req: Request, res: Response) => {
  const data = await docs.createAssignments(actor(req), req.body || {});
  res.status(201).json({ success: true, data });
});

export const updateAssignmentAccess = asyncHandler(async (req: Request, res: Response) => {
  const assignment = await docs.updateAssignmentAccess(actor(req), req.params.id, req.body || {});
  res.json({ success: true, data: { assignment } });
});

export const listMine = asyncHandler(async (req: Request, res: Response) => {
  const assignments = await docs.listMyAssignments(actor(req));
  res.json({ success: true, data: { assignments } });
});

export const getAssignment = asyncHandler(async (req: Request, res: Response) => {
  const data = await docs.getAssignmentDetail(actor(req), req.params.id);
  res.json({ success: true, data });
});

export const saveDraft = asyncHandler(async (req: Request, res: Response) => {
  const assignment = await docs.saveDraft(actor(req), req.params.id, req.body || {});
  res.json({ success: true, data: { assignment } });
});

export const submitAssignment = asyncHandler(async (req: Request, res: Response) => {
  const assignment = await docs.submitAssignment(actor(req), req.params.id, req.body || {}, req);
  res.json({ success: true, data: { assignment } });
});

export const countersignAssignment = asyncHandler(async (req: Request, res: Response) => {
  const assignment = await docs.countersignAssignment(actor(req), req.params.id, req.body || {}, req);
  res.json({ success: true, data: { assignment } });
});

export const voidAssignment = asyncHandler(async (req: Request, res: Response) => {
  const assignment = await docs.voidAssignment(actor(req), req.params.id, req.body?.reason);
  res.json({ success: true, data: { assignment } });
});

export const remindAssignment = asyncHandler(async (req: Request, res: Response) => {
  const assignment = await docs.remindAssignment(actor(req), req.params.id);
  res.json({ success: true, data: { assignment } });
});

export const sendAssignmentSms = asyncHandler(async (req: Request, res: Response) => {
  const data = await docs.sendAssignmentSms(actor(req), req.params.id, req.body || {});
  res.json({ success: true, data });
});

export const sendAssignmentEmail = asyncHandler(async (req: Request, res: Response) => {
  const data = await docs.sendAssignmentEmail(actor(req), req.params.id, req.body || {});
  res.json({ success: true, data });
});

export const getSigningLink = asyncHandler(async (req: Request, res: Response) => {
  const data = await docs.getAssignmentSigningLink(actor(req), req.params.id);
  res.json({ success: true, data });
});

export const streamAssignmentPdf = asyncHandler(async (req: Request, res: Response) => {
  const kind = String(req.query.kind || 'signed');
  const { stream, filename } = await docs.streamAssignmentPdf(actor(req), req.params.id, kind);
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `inline; filename="${filename}"`);
  stream.pipe(res);
});

export const approveAssignment = countersignAssignment;

export const listApprovingManagers = asyncHandler(async (req: Request, res: Response) => {
  const managers = await docs.listApprovingManagers(actor(req));
  res.json({ success: true, data: { managers } });
});

export const updateApprovingManager = asyncHandler(async (req: Request, res: Response) => {
  const assignment = await docs.updateApprovingManager(actor(req), req.params.id, req.body || {});
  res.json({ success: true, data: { assignment } });
});

export const resendManagerApprovalSms = asyncHandler(async (req: Request, res: Response) => {
  const data = await docs.resendManagerApprovalSms(actor(req), req.params.id);
  res.json({ success: true, data });
});

export const getEmployeeLicense = asyncHandler(async (req: Request, res: Response) => {
  const data = await docs.getEmployeeLicenseFile(actor(req), req.params.id);
  res.json({ success: true, data });
});

export const streamEmployeeLicenseImage = asyncHandler(async (req: Request, res: Response) => {
  const file = await docs.streamEmployeeLicenseImage(actor(req), req.params.id);
  res.setHeader('Content-Type', file.contentType || 'image/jpeg');
  res.setHeader('Cache-Control', 'private, no-store');
  file.stream.pipe(res);
});

export const saveAssignmentLicense = asyncHandler(async (req: Request, res: Response) => {
  const image = req.file ? { buffer: req.file.buffer, mimetype: req.file.mimetype } : undefined;
  const data = await docs.saveSignedInLicense(actor(req), req.params.id, req.body || {}, image);
  res.json({ success: true, data });
});

export const getEmployeeFile = asyncHandler(async (req: Request, res: Response) => {
  const data = await docs.getEmployeeFile(actor(req), req.params.employeeId);
  res.json({ success: true, data });
});

export const getEmployerSettings = asyncHandler(async (req: Request, res: Response) => {
  const { getEmployerSettings } = await import('../services/employeeDocs/employerSettings');
  const data = await getEmployerSettings(actor(req));
  res.json({ success: true, data });
});

export const saveEmployerSettings = asyncHandler(async (req: Request, res: Response) => {
  const { saveEmployerSettings } = await import('../services/employeeDocs/employerSettings');
  const data = await saveEmployerSettings(actor(req), req.body || {});
  res.json({ success: true, data });
});

export const getI9Section2 = asyncHandler(async (req: Request, res: Response) => {
  const { getI9Section2Draft } = await import('../services/employeeDocs/i9Section2');
  const data = await getI9Section2Draft(actor(req), req.params.id);
  res.json({ success: true, data });
});

export const completeI9Section2 = asyncHandler(async (req: Request, res: Response) => {
  const { completeI9Section2 } = await import('../services/employeeDocs/i9Section2');
  const data = await completeI9Section2(actor(req), req.params.id, req.body || {}, req);
  res.json({ success: true, data });
});

export const streamTemplatePagePdf = asyncHandler(async (req: Request, res: Response) => {
  const page = await docs.streamTemplatePagePdf(actor(req), req.params.id, Number(req.params.page));
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `inline; filename="${page.filename}"`);
  res.send(page.buffer);
});
