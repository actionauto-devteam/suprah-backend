import { redactText } from '../dealerscloudDryRun/redact';

export function redactLogLine(line: string): string {
  return redactText(line).replace(/\[dc-dry-run\]/g, '[dc-appt-sync]');
}

export function actionLogLine(type: string, id: string, status: string): string {
  return `[dc-appt-sync] ${type} ${id} ${status}`;
}

export { redactText };
