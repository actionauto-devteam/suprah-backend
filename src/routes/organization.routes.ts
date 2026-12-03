import express from 'express';
import auth from '../middleware/auth.middleware';
import authorize from '../middleware/role.middleware';
import { requireAdmin } from '../middleware/rbac.middleware';
import {
    listPublicOrganizations,
    createOrganization,
    deleteOrganization,
    getMembers,
    getOrganization,
    removeMember,
    updateMemberDispatcherAccess,
    updateMemberFinanceAccess,
    updateMemberOneRoomAccess,
    updateOrganization,
    updateOwnOrganizationSubscription,
} from '../controllers/organization.controller';

const router = express.Router();

router.get('/public', listPublicOrganizations);

router.use(auth());

router.post('/', authorize(['admin', 'super_admin']), createOrganization);
router.get('/:id', getOrganization);
router.patch('/:id', requireAdmin, updateOrganization);
router.patch('/:id/subscription', requireAdmin, updateOwnOrganizationSubscription);
router.delete('/:id', authorize(['super_admin']), deleteOrganization);

router.get('/:id/members', getMembers);
router.patch('/:id/members/:userId/dispatcher-access', requireAdmin, updateMemberDispatcherAccess);
router.patch('/:id/members/:userId/finance-access', requireAdmin, updateMemberFinanceAccess);
router.patch('/:id/members/:userId/one-room-access', requireAdmin, updateMemberOneRoomAccess);
router.delete('/:id/members/:userId', requireAdmin, removeMember);

export default router;