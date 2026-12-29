import { AsyncLocalStorage } from 'async_hooks';
import type { Request } from 'express';

export interface MobileClientStore {
  isMobileApp: boolean;
}

const storage = new AsyncLocalStorage<MobileClientStore>();

export function isMobileAppRequest(req: Request): boolean {
  const header = String(req.headers['x-suprah-client'] || '').trim().toLowerCase();
  if (header === 'mobile' || header === 'ios' || header === 'android') return true;
  const ua = String(req.headers['user-agent'] || '');
  return ua.includes('SuprahiOSApp') || ua.includes('SuprahAndroidApp');
}

export function runWithMobileClient<T>(isMobileApp: boolean, fn: () => T): T {
  return storage.run({ isMobileApp }, fn);
}

export function isMobileAppContext(): boolean {
  return storage.getStore()?.isMobileApp === true;
}

export function mobileClientMiddleware(req: Request, _res: unknown, next: () => void): void {
  storage.run({ isMobileApp: isMobileAppRequest(req) }, () => next());
}
