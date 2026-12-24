export class DealsSyncSafetyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DealsSyncSafetyError';
  }
}

const WRITE_WORD = /\b(save|submit|create|update|delete|btnSave)\b/i;

export function assertReadOnlyDealersCloudUrl(url: string): void {
  if (/[?&]DealStatusID=/i.test(url)) {
    throw new DealsSyncSafetyError('DealersCloud deals URL must not include DealStatusID; that filter returns an empty list.');
  }
}

export function assertGetOnly(method: string, url: string): void {
  const verb = method.trim().toUpperCase();
  if (verb !== 'GET') {
    throw new DealsSyncSafetyError(`Closed-deals worker refused ${verb} ${url}. Only GET is allowed after login.`);
  }
}

export function assertClickAllowed(selector: string, purpose: 'login' | 'read'): void {
  if (purpose === 'login') return;
  if (WRITE_WORD.test(selector)) {
    throw new DealsSyncSafetyError(`DealersCloud write click blocked: ${selector}`);
  }
}

export function rejectDealersCloudWrites(): never {
  throw new DealsSyncSafetyError('This worker never writes to DealersCloud.');
}
