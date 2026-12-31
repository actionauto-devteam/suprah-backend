import { Request, Response } from 'express';
import { asyncHandler } from '../utils/asyncHandler';
import { ApiError } from '../utils/ApiError';
import { ApiResponse } from '../utils/ApiResponse';
import {
  addUnsignedVehicle,
  getLeadAgreementLocations,
  getLeadAgreementState,
  getStaffAddendumPdf,
  getStaffAgreement,
  getStaffAgreementPdf,
  removeUnsignedVehicle,
  sendLeadAgreement,
  sendSignedAddendum,
  updateUnsignedLocation,
} from '../services/testDriveAgreement/service';

function actor(req: Request) {
  const u: any = (req as any).user || (req as any).crmUser || {};
  const fromParts = [u.firstName, u.lastName].filter(Boolean).join(' ').trim();
  const name =
    (typeof u.name === 'string' && u.name.trim()) ||
    (typeof u.fullName === 'string' && u.fullName.trim()) ||
    fromParts ||
    (typeof u.email === 'string' && u.email.trim()) ||
    'Team member';
  return {
    userId: u._id || u.id || u.userId,
    name,
    email: u.email,
  };
}

function orgOf(req: Request): string {
  const orgId = String((req as any).orgId || '');
  if (!orgId) throw new ApiError(400, 'Organization context missing');
  return orgId;
}

function requireStaff(req: Request) {
  const user = (req as any).user || (req as any).crmUser;
  if (!user) throw new ApiError(401, 'Please authenticate');
  return actor(req);
}

export const getLeadTestDriveAgreement = asyncHandler(async (req: Request, res: Response) => {
  const staff = requireStaff(req);
  const data = await getLeadAgreementState(orgOf(req), String(req.params.id), staff);
  res.json(new ApiResponse(200, data, 'Test drive agreement'));
});

export const getLeadTestDriveAgreementLocations = asyncHandler(async (req: Request, res: Response) => {
  const staff = requireStaff(req);
  const data = await getLeadAgreementLocations(orgOf(req), String(req.params.id), staff);
  res.json(new ApiResponse(200, data, 'Test drive locations'));
});

export const sendLeadTestDriveAgreement = asyncHandler(async (req: Request, res: Response) => {
  const staff = requireStaff(req);
  const data = await sendLeadAgreement({
    orgId: orgOf(req),
    leadId: String(req.params.id),
    actor: staff,
    body: req.body || {},
    ipAddress: req.ip,
  });
  res.status(data.duplicate ? 200 : 201).json(new ApiResponse(data.duplicate ? 200 : 201, data, data.duplicate ? 'Agreement already sent' : 'Test drive agreement sent'));
});

export const resendLeadTestDriveAgreement = asyncHandler(async (req: Request, res: Response) => {
  const staff = requireStaff(req);
  const data = await sendLeadAgreement({
    orgId: orgOf(req),
    leadId: String(req.params.id),
    actor: staff,
    body: req.body || {},
    ipAddress: req.ip,
    resendOnly: true,
  });
  res.json(new ApiResponse(200, data, data.duplicate ? 'Agreement already sent' : 'Test drive agreement resent'));
});

export const updateLeadTestDriveAgreementLocation = asyncHandler(async (req: Request, res: Response) => {
  const staff = requireStaff(req);
  const data = await updateUnsignedLocation(orgOf(req), String(req.params.id), staff, req.body?.locationId);
  res.json(new ApiResponse(200, data, data.linkInvalidated ? 'Store updated. Send the agreement again so the customer gets a new link.' : 'Store updated'));
});

export const addLeadTestDriveAgreementVehicle = asyncHandler(async (req: Request, res: Response) => {
  const staff = requireStaff(req);
  const data = await addUnsignedVehicle(orgOf(req), String(req.params.id), staff, req.body || {});
  res.json(new ApiResponse(200, data, data.linkInvalidated ? 'Vehicle added. Send the agreement again so the customer gets a new link.' : 'Vehicle added'));
});

export const removeLeadTestDriveAgreementVehicle = asyncHandler(async (req: Request, res: Response) => {
  const staff = requireStaff(req);
  const data = await removeUnsignedVehicle(orgOf(req), String(req.params.id), staff, req.body || {});
  res.json(new ApiResponse(200, data, data.linkInvalidated ? 'Vehicle removed. Send the agreement again so the customer gets a new link.' : 'Vehicle removed'));
});

export const sendLeadTestDriveAddendum = asyncHandler(async (req: Request, res: Response) => {
  const staff = requireStaff(req);
  const data = await sendSignedAddendum({
    orgId: orgOf(req),
    leadId: String(req.params.id),
    actor: staff,
    body: req.body || {},
    ipAddress: req.ip,
  });
  res.status(data.duplicate ? 200 : 201).json(new ApiResponse(data.duplicate ? 200 : 201, data, data.duplicate ? 'Addendum already sent' : 'Addendum sent'));
});

export const getLeadTestDriveAgreementDetail = asyncHandler(async (req: Request, res: Response) => {
  requireStaff(req);
  const data = await getStaffAgreement(orgOf(req), String(req.params.id), String(req.params.agreementId));
  res.json(new ApiResponse(200, data, 'Test drive agreement'));
});

export const downloadLeadTestDriveAgreementPdf = asyncHandler(async (req: Request, res: Response) => {
  requireStaff(req);
  const { pdf, filename } = await getStaffAgreementPdf(orgOf(req), String(req.params.id), String(req.params.agreementId));
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.setHeader('Cache-Control', 'no-store');
  res.send(pdf);
});

export const downloadLeadTestDriveAddendumPdf = asyncHandler(async (req: Request, res: Response) => {
  requireStaff(req);
  const { pdf, filename } = await getStaffAddendumPdf(
    orgOf(req),
    String(req.params.id),
    String(req.params.agreementId),
    String(req.params.addendumId),
  );
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.setHeader('Cache-Control', 'no-store');
  res.send(pdf);
});
