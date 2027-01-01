import { Request, Response, NextFunction } from 'express';
import { asyncHandler } from '../utils/asyncHandler';
import {
  PublicAgreementError,
  getPublicAddendum,
  getPublicAddendumCopyPdf,
  getPublicAgreement,
  getPublicCopyPdf,
  submitPublicAddendum,
  submitPublicAgreement,
  uploadPublicLicensePhotos,
} from '../services/testDriveAgreement/service';

function sendPublicError(error: unknown, res: Response, next: NextFunction) {
  if (error instanceof PublicAgreementError) {
    return res.status(error.statusCode).json({
      success: false,
      error: error.message,
      message: error.message,
      code: error.publicCode,
    });
  }
  return next(error);
}

export const getPublicTestDriveAgreement = asyncHandler(async (req: Request, res: Response, next: NextFunction) => {
  try {
    const data = await getPublicAgreement(String(req.params.token || ''));
    res.setHeader('Cache-Control', 'no-store');
    res.json({ success: true, data });
  } catch (error) {
    sendPublicError(error, res, next);
  }
});

export const submitPublicTestDriveAgreement = asyncHandler(async (req: Request, res: Response, next: NextFunction) => {
  try {
    const data = await submitPublicAgreement(String(req.params.token || ''), req.body || {}, req);
    res.setHeader('Cache-Control', 'no-store');
    res.json({ success: true, data });
  } catch (error) {
    sendPublicError(error, res, next);
  }
});

export const uploadPublicTestDriveLicensePhotos = asyncHandler(async (req: Request, res: Response, next: NextFunction) => {
  try {
    const files = (req as any).files || {};
    const front = Array.isArray(files.front) ? files.front[0] : files.front;
    const back = Array.isArray(files.back) ? files.back[0] : files.back;
    const data = await uploadPublicLicensePhotos(String(req.params.token || ''), { front, back }, req.body || {});
    res.setHeader('Cache-Control', 'no-store');
    res.json({ success: true, data });
  } catch (error) {
    sendPublicError(error, res, next);
  }
});

export const getPublicTestDriveCopy = asyncHandler(async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { pdf, filename } = await getPublicCopyPdf(String(req.params.token || ''));
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${filename}"`);
    res.setHeader('Cache-Control', 'no-store');
    res.send(pdf);
  } catch (error) {
    sendPublicError(error, res, next);
  }
});

export const getPublicTestDriveAddendum = asyncHandler(async (req: Request, res: Response, next: NextFunction) => {
  try {
    const data = await getPublicAddendum(String(req.params.token || ''));
    res.setHeader('Cache-Control', 'no-store');
    res.json({ success: true, data });
  } catch (error) {
    sendPublicError(error, res, next);
  }
});

export const submitPublicTestDriveAddendum = asyncHandler(async (req: Request, res: Response, next: NextFunction) => {
  try {
    const data = await submitPublicAddendum(String(req.params.token || ''), req.body || {}, req);
    res.setHeader('Cache-Control', 'no-store');
    res.json({ success: true, data });
  } catch (error) {
    sendPublicError(error, res, next);
  }
});

export const getPublicTestDriveAddendumCopy = asyncHandler(async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { pdf, filename } = await getPublicAddendumCopyPdf(String(req.params.token || ''));
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${filename}"`);
    res.setHeader('Cache-Control', 'no-store');
    res.send(pdf);
  } catch (error) {
    sendPublicError(error, res, next);
  }
});
