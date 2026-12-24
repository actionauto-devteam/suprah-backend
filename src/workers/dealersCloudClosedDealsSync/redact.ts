import { redactText } from '../dealerscloudDryRun/redact';

export function redactLogLine(line: string): string {
  return redactText(line).replace(/\[dc-dry-run\]/g, '[dc-deals-sync]');
}

export { redactText };
