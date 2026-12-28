import type { ParsedDealersCloudEmployee } from './types';

function decode(value: string): string {
  return value
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function splitRoles(value: string): string[] {
  return value
    .split(/[,|;]/)
    .map((role) => role.trim())
    .filter(Boolean);
}

export function computeIsSalesRep(roles: string[], designation?: string | null): boolean {
  const normalizedRoles = roles.map((role) => role.trim().toLowerCase());
  if (normalizedRoles.includes('sales rep')) return true;
  const designationText = String(designation || '').trim().toLowerCase();
  if (designationText === 'sales representative' && normalizedRoles.length === 0) return true;
  return false;
}

export function computeIsFinanceRep(roles: string[], designation?: string | null): boolean {
  const haystack = [...roles, String(designation || '')].join(' ').toLowerCase();
  return /\b(f\s*&\s*i|finance|funding)\b/.test(haystack);
}

function headerIndex(headers: string[], names: string[]): number {
  const wanted = names.map((name) => name.toLowerCase());
  return headers.findIndex((header) => wanted.includes(header.toLowerCase()));
}

export function parseEmployeesFromHtml(html: string): { employees: ParsedDealersCloudEmployee[]; errors: string[] } {
  const source = String(html || '');
  const tableMatch = source.match(/<table[^>]*id=["']datatable_orders["'][^>]*>([\s\S]*?)<\/table>/i);
  if (!tableMatch) {
    return { employees: [], errors: ['Employee table #datatable_orders was not found.'] };
  }
  const table = tableMatch[1];
  const headerCells = Array.from(table.matchAll(/<th[^>]*>([\s\S]*?)<\/th>/gi)).map((match) => decode(match[1]));
  const nameIdx = headerIndex(headerCells, ['Name']);
  const designationIdx = headerIndex(headerCells, ['Designation']);
  const rolesIdx = headerIndex(headerCells, ['Roles']);
  const errors: string[] = [];
  const employees: ParsedDealersCloudEmployee[] = [];
  const rows = Array.from(table.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi));
  for (const [index, rowMatch] of rows.entries()) {
    const rowHtml = rowMatch[1];
    if (/<th[\s>]/i.test(rowHtml)) continue;
    try {
      const cells = Array.from(rowHtml.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)).map((match) => match[1]);
      if (!cells.length) continue;
      const businessIdMatch = rowHtml.match(/<input[^>]*class=["'][^"']*BusinessID[^"']*["'][^>]*>/i)
        || rowHtml.match(/<input[^>]*name=["']BusinessID["'][^>]*>/i);
      const businessId = businessIdMatch
        ? (businessIdMatch[0].match(/value=["']([^"']+)["']/) || [])[1] || ''
        : '';
      const name = decode(cells[nameIdx >= 0 ? nameIdx : 0] || '');
      const designation = designationIdx >= 0 ? decode(cells[designationIdx] || '') : '';
      const roles = rolesIdx >= 0 ? splitRoles(decode(cells[rolesIdx] || '')) : [];
      if (!businessId || !name) {
        errors.push(`employee row ${index}: missing businessId or name`);
        continue;
      }
      employees.push({
        businessId,
        name,
        designation: designation || null,
        roles,
        isSalesRep: computeIsSalesRep(roles, designation),
        isFinanceRep: computeIsFinanceRep(roles, designation),
      });
    } catch (err) {
      errors.push(`employee row ${index}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return { employees, errors };
}

export function parseEmployeeRecords(rows: unknown[]): ParsedDealersCloudEmployee[] {
  return (rows || []).flatMap((row) => {
    if (!row || typeof row !== 'object') return [];
    const record = row as Record<string, unknown>;
    const businessId = String(record.businessId || record.BusinessID || '').trim();
    const name = String(record.name || record.Name || '').trim();
    if (!businessId || !name) return [];
    const roles = Array.isArray(record.roles)
      ? record.roles.map((role) => String(role).trim()).filter(Boolean)
      : splitRoles(String(record.roles || record.Roles || ''));
    const designation = String(record.designation || record.Designation || '').trim() || null;
    return [{
      businessId,
      name,
      designation,
      roles,
      isSalesRep: computeIsSalesRep(roles, designation),
      isFinanceRep: computeIsFinanceRep(roles, designation),
    }];
  });
}
