import { summarizeSecretPresence } from './redact';

export class EnvValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EnvValidationError';
  }
}

export interface WorkerEnv {
  dealersCloudUrl: string;
  dealersCloudUsername: string;
  dealersCloudPassword: string;
  suprahApiUrl: string;
  suprahBotToken: string;
}

export interface EnvNeed {
  dealersCloud: boolean;
  suprahApi: boolean;
}

function required(env: NodeJS.ProcessEnv, key: string): string {
  const value = String(env[key] ?? '').trim();
  if (!value) throw new EnvValidationError(`Missing required env var ${key}.`);
  return value;
}

function optionalUrl(raw: string, key: string): string {
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
      throw new EnvValidationError(`${key} must be an http(s) URL.`);
    }
    return url.href.replace(/\/$/, '');
  } catch (err) {
    if (err instanceof EnvValidationError) throw err;
    throw new EnvValidationError(`${key} must be a valid URL.`);
  }
}

export function loadWorkerEnv(env: NodeJS.ProcessEnv, need: EnvNeed): WorkerEnv {
  const dealersCloudUrl = need.dealersCloud
    ? optionalUrl(required(env, 'DEALERSCLOUD_BOT_URL'), 'DEALERSCLOUD_BOT_URL')
    : String(env.DEALERSCLOUD_BOT_URL || '').trim();
  const dealersCloudUsername = need.dealersCloud ? required(env, 'DEALERSCLOUD_BOT_USERNAME') : String(env.DEALERSCLOUD_BOT_USERNAME || '');
  const dealersCloudPassword = need.dealersCloud ? required(env, 'DEALERSCLOUD_BOT_PASSWORD') : String(env.DEALERSCLOUD_BOT_PASSWORD || '');
  // The inventory FTP login cannot open the deals index. The browser bot vars are required.
  const suprahApiUrl = need.suprahApi
    ? optionalUrl(required(env, 'SUPRAH_API_URL'), 'SUPRAH_API_URL')
    : String(env.SUPRAH_API_URL || '').trim();
  const suprahBotToken = need.suprahApi ? required(env, 'SUPRAH_BOT_TOKEN') : String(env.SUPRAH_BOT_TOKEN || '');
  return {
    dealersCloudUrl,
    dealersCloudUsername,
    dealersCloudPassword,
    suprahApiUrl,
    suprahBotToken,
  };
}

export function envPresenceSummary(env: NodeJS.ProcessEnv): Record<string, 'set' | 'missing'> {
  return {
    DEALERSCLOUD_BOT_URL: summarizeSecretPresence(env.DEALERSCLOUD_BOT_URL),
    DEALERSCLOUD_BOT_USERNAME: summarizeSecretPresence(env.DEALERSCLOUD_BOT_USERNAME),
    DEALERSCLOUD_BOT_PASSWORD: summarizeSecretPresence(env.DEALERSCLOUD_BOT_PASSWORD),
    SUPRAH_API_URL: summarizeSecretPresence(env.SUPRAH_API_URL),
    SUPRAH_BOT_TOKEN: summarizeSecretPresence(env.SUPRAH_BOT_TOKEN),
  };
}

export function dealDeskBaseUrl(apiUrl: string): string {
  const trimmed = apiUrl.replace(/\/$/, '');
  if (/\/api\/crm\/deal-desk$/i.test(trimmed)) return trimmed;
  if (/\/api$/i.test(trimmed)) return `${trimmed}/crm/deal-desk`;
  return `${trimmed}/api/crm/deal-desk`;
}
