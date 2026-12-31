import {
  decryptPublicToken,
  encryptPublicToken,
  frontendBaseUrl,
  generatePublicToken,
  hashPublicToken,
  isPublicTokenExpired,
} from '../employeeDocs/publicToken';

/** Test-drive links are meant to be filled out on the spot. */
export const TEST_DRIVE_TOKEN_HOURS = 72;

export {
  decryptPublicToken,
  encryptPublicToken,
  generatePublicToken,
  hashPublicToken,
  isPublicTokenExpired,
};

export function testDriveTokenExpiry(from = new Date()): Date {
  return new Date(from.getTime() + TEST_DRIVE_TOKEN_HOURS * 60 * 60 * 1000);
}

export function testDriveAgreementUrl(token: string): string {
  return `${frontendBaseUrl()}/test-drive-agreement/${encodeURIComponent(token)}`;
}
