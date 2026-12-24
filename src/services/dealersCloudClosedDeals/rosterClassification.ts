/**
 * Sales roster classification is config-driven so borderline names can be
 * updated after Jason confirms them. Do not hardcode staff names here.
 */

export interface SalesRosterClassificationConfig {
  excludeDepartments: string[];
  financeDepartments: string[];
  financeTitlePattern: string;
  testAccountNeedles: string[];
  salesRepRoles: string[];
}

export const DEFAULT_SALES_ROSTER_CLASSIFICATION: SalesRosterClassificationConfig = {
  excludeDepartments: ['onlineteam'],
  financeDepartments: ['fundingteam', 'finance', 'fi', 'f&i'],
  financeTitlePattern: '\\b(finance|f\\s*&\\s*i|f and i|funding)\\b',
  testAccountNeedles: ['customer test', 'test account', 'dummy user', 'qa bot'],
  salesRepRoles: ['sales rep', 'sales'],
};

export function loadSalesRosterClassification(
  env: NodeJS.ProcessEnv = process.env,
): SalesRosterClassificationConfig {
  const raw = String(env.DEALERSCLOUD_SALES_ROSTER_CONFIG || '').trim();
  if (!raw) return { ...DEFAULT_SALES_ROSTER_CLASSIFICATION };
  try {
    const parsed = JSON.parse(raw) as Partial<SalesRosterClassificationConfig>;
    return {
      excludeDepartments: parsed.excludeDepartments || DEFAULT_SALES_ROSTER_CLASSIFICATION.excludeDepartments,
      financeDepartments: parsed.financeDepartments || DEFAULT_SALES_ROSTER_CLASSIFICATION.financeDepartments,
      financeTitlePattern: parsed.financeTitlePattern || DEFAULT_SALES_ROSTER_CLASSIFICATION.financeTitlePattern,
      testAccountNeedles: parsed.testAccountNeedles || DEFAULT_SALES_ROSTER_CLASSIFICATION.testAccountNeedles,
      salesRepRoles: parsed.salesRepRoles || DEFAULT_SALES_ROSTER_CLASSIFICATION.salesRepRoles,
    };
  } catch {
    return { ...DEFAULT_SALES_ROSTER_CLASSIFICATION };
  }
}
