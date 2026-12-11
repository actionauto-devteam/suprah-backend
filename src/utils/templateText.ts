/**
 * Fills a message template with the lead's details. The website's lead message
 * box uses the same rules, so a template reads the same everywhere.
 *
 * - {{firstName}}: the first name, or "there" when the name is missing or a
 *   placeholder ("Unknown", "-"), so "Hi {{firstName}}," reads "Hi there,".
 * - {{lastName}}: the last name, or nothing (with the space before it).
 * - {{vehicle}}: year make model, or "vehicle" when the lead has no car yet.
 */
export interface TemplateValues {
  firstName?: string | null;
  lastName?: string | null;
  vehicle?: string | null;
}

const PLACEHOLDER_NAME = /^(unknown|n\/a|-+)$/i;

export function realName(value?: string | null): string {
  const name = String(value || '').trim();
  return name && !PLACEHOLDER_NAME.test(name) ? name : '';
}

export function fillTemplateText(body: string, values: TemplateValues): string {
  const firstName = realName(values.firstName) || 'there';
  const lastName = realName(values.lastName);
  const vehicle = String(values.vehicle || '').trim() || 'vehicle';
  const text = lastName ? body : body.replace(/[ \t]*\{\{lastName\}\}/g, '');
  return text
    .split('{{firstName}}').join(firstName)
    .split('{{lastName}}').join(lastName)
    .split('{{vehicle}}').join(vehicle);
}
