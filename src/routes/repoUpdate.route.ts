import express from 'express';
import repoUpdateController from '../controllers/repoUpdate.controller';
import auth from '../middleware/auth.middleware';
import authorize from '../middleware/role.middleware';
import validate from '../middleware/validate.middleware';
import {
  createTrackedRepositorySchema,
  listRepoUpdatesSchema,
  syncRepoUpdatesSchema,
  updateTrackedRepositorySchema,
} from '../validations/repoUpdate.validation';

const router = express.Router();
const admins = authorize(
  ['super_admin', 'admin'],
  'Only an administrator can change which repositories are tracked.',
);

router.get('/', auth(), validate(listRepoUpdatesSchema), repoUpdateController.list);
router.get('/repositories', auth(), repoUpdateController.listRepositories);
router.post(
  '/repositories',
  auth(),
  admins,
  validate(createTrackedRepositorySchema),
  repoUpdateController.createRepository,
);
router.patch(
  '/repositories/:key',
  auth(),
  admins,
  validate(updateTrackedRepositorySchema),
  repoUpdateController.updateRepository,
);
router.post('/sync', auth(), validate(syncRepoUpdatesSchema), repoUpdateController.sync);

// Public GitHub webhook. User JWT is not required; HMAC is checked when
// GITHUB_WEBHOOK_SECRET is set. Registered after the authenticated paths
// so "webhook" is never treated as a repository key.
router.post('/webhook/github', repoUpdateController.githubWebhook);

export default router;
