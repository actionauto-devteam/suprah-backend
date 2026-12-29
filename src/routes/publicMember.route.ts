import express from 'express';
import { memberVerifyLimiter, verifyPublicMember } from '../controllers/publicMember.controller';

const router = express.Router();

router.get('/:token', memberVerifyLimiter, verifyPublicMember);

export default router;
