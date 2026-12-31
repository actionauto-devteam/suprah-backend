import { Request, Response } from 'express';
import { ApiError } from '../utils/ApiError';
import { readAiStoreCall, startAiStoreCall } from '../services/aiStoreCall.service';

export async function postAiStoreCall(req: Request, res: Response) {
  try {
    const key = req.externalRepKey;
    if (!key) throw new ApiError(401, 'Unauthorized');
    const data = await startAiStoreCall({
      organizationId: key.organizationId,
      keyId: key.id,
      ...(req.body || {}),
    });
    res.status(202).json({ success: true, data });
  } catch (error) {
    if (error instanceof ApiError) {
      const reason = (error.errors?.[0] as { reason?: string } | undefined)?.reason;
      res.status(error.statusCode).json({ success: false, message: error.message, reason: reason || null });
      return;
    }
    throw error;
  }
}

export async function getAiStoreCall(req: Request, res: Response) {
  try {
    const key = req.externalRepKey;
    if (!key) throw new ApiError(401, 'Unauthorized');
    const data = await readAiStoreCall(key.organizationId, String(req.params.id || ''));
    res.json({ success: true, data });
  } catch (error) {
    if (error instanceof ApiError) {
      res.status(error.statusCode).json({ success: false, message: error.message });
      return;
    }
    throw error;
  }
}
