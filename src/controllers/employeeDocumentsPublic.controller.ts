import { Request, Response, NextFunction } from 'express';
import { asyncHandler } from '../utils/asyncHandler';
import { PublicDocumentError } from '../services/employeeDocs/publicAccess';
import * as publicDocs from '../services/employeeDocs/publicAccess';

function sendPublicError(error: unknown, res: Response, next: NextFunction) {
  if (error instanceof PublicDocumentError) {
    return res.status(error.statusCode).json({
      error: error.message,
      code: error.publicCode,
      success: false,
      message: error.message,
    });
  }
  return next(error);
}

export const getPublicDocument = asyncHandler(async (req: Request, res: Response, next: NextFunction) => {
  try {
    const data = await publicDocs.getPublicAssignment(req.params.token);
    res.json({ success: true, data, ...data });
  } catch (error) {
    sendPublicError(error, res, next);
  }
});

export const savePublicDraft = asyncHandler(async (req: Request, res: Response, next: NextFunction) => {
  try {
    const data = await publicDocs.savePublicDraft(req.params.token, req.body || {});
    res.json({ success: true, data, ...data });
  } catch (error) {
    sendPublicError(error, res, next);
  }
});

export const submitPublicDocument = asyncHandler(async (req: Request, res: Response, next: NextFunction) => {
  try {
    const data = await publicDocs.submitPublicAssignment(req.params.token, req.body || {}, req);
    res.json({ success: true, data, ...data });
  } catch (error) {
    sendPublicError(error, res, next);
  }
});

export const streamPublicPdf = asyncHandler(async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { stream, filename } = await publicDocs.streamPublicSignedPdf(req.params.token);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${filename}"`);
    stream.pipe(res);
  } catch (error) {
    sendPublicError(error, res, next);
  }
});
