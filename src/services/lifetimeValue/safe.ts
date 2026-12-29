import logger from '../../utils/logger';

/** Tracking must never break login, invites, sales, or garage flows. */
export function trackLifetimeValueSafe(label: string, work: () => Promise<unknown> | unknown): void {
  Promise.resolve()
    .then(work)
    .catch((err) => {
      try {
        logger.warn({ err: err instanceof Error ? err.message : 'error', label }, '[lifetime-value] tracking skipped');
      } catch {
        // Logging must not throw either.
      }
    });
}
