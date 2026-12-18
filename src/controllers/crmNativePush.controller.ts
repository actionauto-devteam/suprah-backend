import { Request, Response } from 'express';
import { asyncHandler } from '../utils/asyncHandler';
import { ApiError } from '../utils/ApiError';
import { registerNativePushDevice, unregisterNativePushDevice } from '../services/nativePushRegistry.service';

export const registerCrmNativePush = asyncHandler(async (req: Request, res: Response) => {
  if (!req.crmUser?._id) throw new ApiError(401, 'CRM authentication required. Please log in.');
  await registerNativePushDevice({
    model: 'CrmUser',
    userId: String(req.crmUser._id),
    email: req.crmUser.email,
    input: req.body || {},
  });
  return res.status(200).json({ ok: true });
});

export const unregisterCrmNativePush = asyncHandler(async (req: Request, res: Response) => {
  if (!req.crmUser?._id) throw new ApiError(401, 'CRM authentication required. Please log in.');
  const queryToken = Array.isArray(req.query.token) ? req.query.token[0] : req.query.token;
  await unregisterNativePushDevice({
    model: 'CrmUser',
    userId: String(req.crmUser._id),
    token: req.body?.token ?? queryToken,
  });
  return res.status(200).json({ ok: true });
});
