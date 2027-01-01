import { Request, Response, NextFunction } from 'express';
import { asyncHandler } from '../utils/asyncHandler';
import { ApiError } from '../utils/ApiError';
import * as managerPublic from '../services/employeeDocs/managerPublicAccess';

function sendError(error: unknown, res: Response, next: NextFunction) {
  if (error instanceof ApiError) {
    return res.status(error.statusCode).json({
      success: false,
      message: error.message,
      error: error.message,
    });
  }
  return next(error);
}

export const getManagerApproval = asyncHandler(async (req: Request, res: Response, next: NextFunction) => {
  try {
    const data = await managerPublic.getManagerApprovalPacket(req.params.token);
    res.json({ success: true, data });
  } catch (error) {
    sendError(error, res, next);
  }
});

export const streamManagerApprovalPdf = asyncHandler(async (req: Request, res: Response, next: NextFunction) => {
  try {
    const page = req.query.page ? Number(req.query.page) : undefined;
    const pdf = await managerPublic.streamManagerApprovalPdf(req.params.token, page);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${pdf.filename}"`);
    res.setHeader('Cache-Control', 'private, no-store');
    res.send(pdf.buffer);
  } catch (error) {
    sendError(error, res, next);
  }
});

export const submitManagerApproval = asyncHandler(async (req: Request, res: Response, next: NextFunction) => {
  try {
    const data = await managerPublic.submitManagerApproval(req.params.token, req.body || {}, req);
    res.json({ success: true, data });
  } catch (error) {
    sendError(error, res, next);
  }
});
