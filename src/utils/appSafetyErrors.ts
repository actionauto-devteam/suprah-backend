import { ApiError } from './ApiError';

export const APP_SAFETY_ERROR = {
  AI_CONSENT_REQUIRED: 'AI_CONSENT_REQUIRED',
  USER_BLOCKED: 'USER_BLOCKED',
  REPORT_DUPLICATE: 'REPORT_DUPLICATE',
  FORBIDDEN: 'FORBIDDEN',
  NOT_FOUND: 'NOT_FOUND',
  VALIDATION: 'VALIDATION',
  RATE_LIMITED: 'RATE_LIMITED',
} as const;

export function safetyError(statusCode: number, message: string, errorType: string): ApiError {
  const err = new ApiError(statusCode, message);
  (err as ApiError & { errorType?: string }).errorType = errorType;
  return err;
}
