import fs from 'fs';
import path from 'path';

const FILENAMES = [
  '01-new-hire-onboarding-packet-spanish.pdf',
  '02-new-hire-onboarding-packet-english.pdf',
  '04-new-hire-sales-packet-with-utah-salesperson-license.pdf',
  '05-location-sharing-consent-and-philippine-conduct-policy.pdf',
] as const;

export function bundledEmployeeDocPath(filename: string): string {
  const candidates = [
    path.join(__dirname, '../../assets/employee-docs', filename),
    path.join(__dirname, '../../../src/assets/employee-docs', filename),
    path.join(process.cwd(), 'src/assets/employee-docs', filename),
    path.join(process.cwd(), 'dist/assets/employee-docs', filename),
    path.join(process.cwd(), 'assets/employee-docs', filename),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error(`Bundled employee document PDF not found: ${filename}`);
}

export function readBundledEmployeeDoc(filename: string): Buffer {
  return fs.readFileSync(bundledEmployeeDocPath(filename));
}

export function listBundledEmployeeDocFilenames(): string[] {
  return [...FILENAMES];
}
