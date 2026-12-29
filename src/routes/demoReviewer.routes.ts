import express from 'express';
import rateLimit from 'express-rate-limit';
import auth from '../middleware/auth.middleware';
import Organization from '../models/Organization.model';
import { ApiError } from '../utils/ApiError';
import { isDemoWorkspaceOrg } from '../services/demoWorkspace.service';
import { provisionDemoReviewerWorkspace } from '../services/demoReviewerProvision.service';

const router = express.Router();

const provisionLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => String((req as any).user?._id ?? req.ip),
  message: { success: false, message: 'Too many demo provision attempts. Wait 15 minutes and try again.' },
});

router.post('/provision', auth(), provisionLimiter, async (req, res, next) => {
  try {
    const user = req.user;
    if (!user) throw new ApiError(401, 'Unauthorized');

    const isSuperAdmin = user.role === 'super_admin';
    let isRealDealershipOwner = false;
    if (!isSuperAdmin && user.organizationId) {
      const org = await Organization.findById(user.organizationId).select('ownerId isDemoWorkspace').lean();
      isRealDealershipOwner = Boolean(
        org
        && !(org as any).isDemoWorkspace
        && String((org as any).ownerId) === String(user._id)
        && !(await isDemoWorkspaceOrg(user.organizationId)),
      );
    }
    if (!isSuperAdmin && !isRealDealershipOwner) {
      throw new ApiError(403, 'Only the existing dealership owner can provision the reviewer demo.');
    }

    const staffEmail = String(req.body?.staffEmail ?? '').trim().toLowerCase();
    const driverEmail = String(req.body?.driverEmail ?? '').trim().toLowerCase();
    if (!staffEmail) throw new ApiError(400, 'staffEmail is required');

    const result = await provisionDemoReviewerWorkspace({
      staffEmail,
      driverEmail: driverEmail || undefined,
    });
    res.status(200).json({ success: true, data: result });
  } catch (err) {
    next(err);
  }
});

export default router;
