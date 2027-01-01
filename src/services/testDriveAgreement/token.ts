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
/** Signed copies contain license data. Long enough to save a copy, short enough that a forwarded text expires. */
export const TEST_DRIVE_COPY_TOKEN_DAYS = 30;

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

export function testDriveCopyTokenExpiry(from = new Date()): Date {
  return new Date(from.getTime() + TEST_DRIVE_COPY_TOKEN_DAYS * 24 * 60 * 60 * 1000);
}

export function testDriveCopyUrl(token: string): string {
  return `${frontendBaseUrl()}/test-drive-agreement-copy/${encodeURIComponent(token)}`;
}

export function testDriveAddendumUrl(token: string): string {
  return `${frontendBaseUrl()}/test-drive-agreement-addendum/${encodeURIComponent(token)}`;
}

export function testDriveAddendumCopyUrl(token: string): string {
  return `${frontendBaseUrl()}/test-drive-agreement-addendum-copy/${encodeURIComponent(token)}`;
}
