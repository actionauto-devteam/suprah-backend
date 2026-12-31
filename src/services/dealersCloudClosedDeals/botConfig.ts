/**
 * DealersCloud browser login used by the closed-deal sync and the mismatch lookup.
 * The inventory FTP feed uses DEALERSCLOUD_FTP_* and cannot read deals.
 * Values are never logged.
 */

export const DC_BOT_ENV_NAMES = [
  'DEALERSCLOUD_BOT_URL',
  'DEALERSCLOUD_BOT_USERNAME',
  'DEALERSCLOUD_BOT_PASSWORD',
  'DEALERSCLOUD_DEALS_SYNC_ENABLED',
  'DEALERSCLOUD_DEALS_SYNC_APPLY_SUPRAH',
  'DEALERSCLOUD_DEALS_SYNC_ORG_ID',
  'DEALERSCLOUD_FTP_HOST',
  'DEALERSCLOUD_FTP_USER',
] as const;

function present(value: unknown): boolean {
  return String(value ?? '').trim() !== '';
}

export function dealersCloudBotEnvPresence(env: NodeJS.ProcessEnv = process.env): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  for (const name of DC_BOT_ENV_NAMES) out[name] = present(env[name]);
  return out;
}

export function dealersCloudBotCredentialsReady(env: NodeJS.ProcessEnv = process.env): boolean {
  return present(env.DEALERSCLOUD_BOT_URL) && present(env.DEALERSCLOUD_BOT_USERNAME) && present(env.DEALERSCLOUD_BOT_PASSWORD);
}

export function last120DayRange(now = new Date()): { from: string; to: string } {
  const from = new Date(now.getTime() - 120 * 24 * 60 * 60 * 1000);
  const fmt = (date: Date) => `${date.getUTCMonth() + 1}/${date.getUTCDate()}/${date.getUTCFullYear()}`;
  return { from: fmt(from), to: fmt(now) };
}
