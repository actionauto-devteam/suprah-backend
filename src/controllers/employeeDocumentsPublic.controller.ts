import { Request, Response, NextFunction } from 'express';
import { asyncHandler } from '../utils/asyncHandler';
import config from '../config';
import { PublicDocumentError } from '../services/employeeDocs/publicAccess';
import * as publicDocs from '../services/employeeDocs/publicAccess';
import { restoreSanitizedFieldMaps } from '../services/employeeDocs/values';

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
    const data = await publicDocs.savePublicDraft(
      req.params.token,
      restoreSanitizedFieldMaps(req.body || {}, (req as any).rawBody),
    );
    res.json({ success: true, data, ...data });
  } catch (error) {
    sendPublicError(error, res, next);
  }
});

export const submitPublicDocument = asyncHandler(async (req: Request, res: Response, next: NextFunction) => {
  try {
    const data = await publicDocs.submitPublicAssignment(
      req.params.token,
      restoreSanitizedFieldMaps(req.body || {}, (req as any).rawBody),
      req,
    );
    res.json({ success: true, data, ...data });
  } catch (error) {
    sendPublicError(error, res, next);
  }
});

function applyPublicPdfHeaders(req: Request, res: Response, filename: string) {
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `inline; filename="${filename}"`);
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  res.setHeader('Access-Control-Expose-Headers', 'Content-Disposition, Content-Type, Content-Length');
  const origin = String(req.headers.origin || '').trim();
  const allowedOrigins = String(config.corsOrigin || '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
  if (origin && (allowedOrigins.includes(origin) || allowedOrigins.includes('*') || config.env !== 'production')) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Credentials', 'true');
  }
}

function wantsTemplatePdf(req: Request): boolean {
  const kind = String(req.query.kind || '').trim().toLowerCase();
  return kind === 'template' || kind === 'unsigned';
}

export const streamPublicPdf = asyncHandler(async (req: Request, res: Response, next: NextFunction) => {
  try {
    const payload = wantsTemplatePdf(req)
      ? await publicDocs.streamPublicTemplatePdf(req.params.token)
      : await publicDocs.streamPublicSignedPdf(req.params.token);
    applyPublicPdfHeaders(req, res, payload.filename);
    payload.stream.pipe(res);
  } catch (error) {
    sendPublicError(error, res, next);
  }
});

export const streamPublicTemplatePdf = asyncHandler(async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { stream, filename } = await publicDocs.streamPublicTemplatePdf(req.params.token);
    applyPublicPdfHeaders(req, res, filename);
    stream.pipe(res);
  } catch (error) {
    sendPublicError(error, res, next);
  }
});
