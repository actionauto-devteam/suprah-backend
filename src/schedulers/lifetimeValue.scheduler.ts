import cron from 'node-cron';
import logger from '../utils/logger';
import { snapshotInventoryForAllOrgs } from '../services/lifetimeValue/inventory';
import { purgeExpiredActivityEvents } from '../services/lifetimeValue/retention';

export const initLifetimeValueScheduler = () => {
  cron.schedule('20 2 * * *', async () => {
    try {
      const wrote = await snapshotInventoryForAllOrgs();
      logger.info({ wrote }, '[lifetime-value] daily inventory snapshot finished');
    } catch (err) {
      logger.error({ err }, '[lifetime-value] daily inventory snapshot failed');
    }
    try {
      const removed = await purgeExpiredActivityEvents();
      if (removed) logger.info({ removed }, '[lifetime-value] expired activity events removed');
    } catch (err) {
      logger.error({ err }, '[lifetime-value] activity retention sweep failed');
    }
  });
  logger.info('✓ Lifetime value scheduler initialized - daily inventory snapshot and activity retention');
};
