/**
 * Mirrors Phase A `dealDeskDcHandoff.service.ts` refusal of SSN, DOB, DL,
 * income, and credit keys. The worker never imports the mongoose service.
 */

export const SENSITIVE_KEY =
  /ssn|social|dob|birth|dlnumber|driverlicense|driverslicense|licensenumber|income|creditreport|creditscore|creditfile|bureau/i;

export class SnapshotSafetyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SnapshotSafetyError';
  }
}

export function assertSnapshotSafe(value: unknown, path = 'snapshot'): void {
  if (Array.isArray(value)) {
    value.forEach((item, i) => assertSnapshotSafe(item, `${path}[${i}]`));
    return;
  }
  if (!value || typeof value !== 'object') return;
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (SENSITIVE_KEY.test(key)) {
      throw new SnapshotSafetyError(`Snapshot refused sensitive field ${path}.${key}`);
    }
    assertSnapshotSafe(child, `${path}.${key}`);
  }
}

export function collectSensitiveKeys(value: unknown, path = 'snapshot', acc: string[] = []): string[] {
  if (Array.isArray(value)) {
    value.forEach((item, i) => collectSensitiveKeys(item, `${path}[${i}]`, acc));
    return acc;
  }
  if (!value || typeof value !== 'object') return acc;
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (SENSITIVE_KEY.test(key)) acc.push(`${path}.${key}`);
    collectSensitiveKeys(child, `${path}.${key}`, acc);
  }
  return acc;
}
