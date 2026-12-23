import { Router } from 'express';
import analyticsController from '../controllers/analytics.controller';
import crmAuth from '../middleware/crmAuth.middleware';

const router = Router();

router.use(crmAuth());

router.get('/access',              analyticsController.getAccess);

router.get('/leaderboard/performance', analyticsController.getPerformanceLeaderboard);

router.put('/leaderboard/preference', analyticsController.saveLeaderboardPreference);

router.use(analyticsController.requireAccess);

router.get('/access/staff',        analyticsController.getAccessStaff);

router.put('/access',              analyticsController.saveAccess);

router.get('/leaderboard',         analyticsController.getLeaderboard);

router.get('/leaderboard/settings', analyticsController.getBoardSettingsHandler);

router.put('/leaderboard/settings', analyticsController.saveBoardSettingsHandler);

router.patch('/leaderboard/settings', analyticsController.saveBoardSettingsHandler);

router.get('/leaderboard/employees', analyticsController.getEmployeesBoard);

router.get('/leaderboard/locations', analyticsController.getLocationsBoard);

router.get('/records',             analyticsController.getRecords);

router.get('/my-stats',            analyticsController.getMyStats);

router.get('/overview',            analyticsController.getAnalyticsOverview);

router.get('/activity-feed',       analyticsController.getActivityFeed);

router.get('/users/:userId/stats', analyticsController.getUserStats);

router.get('/export',              analyticsController.exportAnalytics);

router.post('/evaluate-badges',    analyticsController.triggerBadgeEvaluation);

export default router;