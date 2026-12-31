import express from 'express';
import { getPortalSections } from '../controllers/publicMember.controller';

const router = express.Router();

router.get('/sections', getPortalSections);

export default router;
