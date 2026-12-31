import { Request, Response, NextFunction } from 'express';
import { asyncHandler } from '../utils/asyncHandler';
import { PublicAgreementError, getPublicAgreement, submitPublicAgreement } from '../services/testDriveAgreement/service';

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
