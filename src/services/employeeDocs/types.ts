export const TEMPLATE_CATEGORIES = ['onboarding', 'sales_onboarding', 'policy', 'tax', 'other'] as const;
export const TARGET_AUDIENCES = ['all', 'utah', 'philippines', 'sales'] as const;
export const FIELD_TYPES = ['text', 'checkbox', 'radio', 'dropdown', 'signature', 'date'] as const;
export const FIELD_ROLES = ['employee', 'manager'] as const;
export const STEP_GROUPS = ['personal', 'payroll_tax', 'policies', 'licensing', 'additional'] as const;
export const ASSIGNMENT_STATUSES = ['assigned', 'in_progress', 'submitted', 'awaiting_countersign', 'awaiting_i9_section2', 'completed', 'voided'] as const;
export const RECIPIENT_TYPES = ['employee', 'external_new_hire'] as const;
export const SMS_DELIVERY_STATUSES = ['not_sent', 'sent', 'failed'] as const;
export const AWAITING_COUNTERSIGN_STATUSES = ['submitted', 'awaiting_countersign'] as const;
export const LOCKED_ASSIGNMENT_STATUSES = ['submitted', 'awaiting_countersign', 'awaiting_i9_section2', 'completed', 'voided'] as const;

export const CANONICAL_KEYS = [
  'fullName',
  'firstName',
  'lastName',
  'email',
  'phone',
  'streetAddress',
  'city',
  'state',
  'zip',
  'dob',
  'ssn',
  'emergencyContactName',
  'emergencyContactPhone',
  'emergencyContactEmail',
  'routingNumber',
  'accountNumber',
  'bankName',
  'signedDate',
  'tshirtSize',
  'startDate',
  'keyCode',
] as const;

export type TemplateCategory = (typeof TEMPLATE_CATEGORIES)[number];
export type TargetAudience = (typeof TARGET_AUDIENCES)[number];
export type FieldType = (typeof FIELD_TYPES)[number];
export type FieldRole = (typeof FIELD_ROLES)[number];
export type StepGroup = (typeof STEP_GROUPS)[number];
export type AssignmentStatus = (typeof ASSIGNMENT_STATUSES)[number];
export type RecipientType = (typeof RECIPIENT_TYPES)[number];
export type SmsDeliveryStatus = (typeof SMS_DELIVERY_STATUSES)[number];
export type CanonicalKey = (typeof CANONICAL_KEYS)[number];

export interface FieldRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface EmployeeDocumentField {
  name: string;
  pdfName: string;
  label: string;
  type: FieldType;
  page: number;
  rect: FieldRect;
  options?: string[];
  required: boolean;
  sensitive: boolean;
  role: FieldRole;
  section?: string;
  canonicalKey?: CanonicalKey;
  stepGroup?: StepGroup;
}

export interface PolicySection {
  id: string;
  title: string;
  pages: number[];
  summary?: string;
}

export interface BuiltInTemplateSpec {
  filename: string;
  slug: string;
  title: string;
  description: string;
  category: TemplateCategory;
  targetAudience: TargetAudience;
  requiresCountersign: boolean;
  sha256: string;
  pageCount: number;
  policySections: PolicySection[];
}

export interface SignatureStamp {
  fieldName: string;
  page: number;
  rect: FieldRect;
}

export interface FillPdfInput {
  templateBytes: Buffer;
  fields: EmployeeDocumentField[];
  values: Record<string, string | boolean>;
  employeeSignaturePng?: Buffer;
  managerSignaturePng?: Buffer;
  examinerSignaturePng?: Buffer;
  certificate: AuditCertificateInput;
}

export interface AuditCertificateInput {
  documentTitle: string;
  assignmentId: string;
  employeeName: string;
  employeeEmail: string;
  employeePhone?: string;
  employeeSignedAt?: Date;
  employeeIp?: string;
  employeeUserAgent?: string;
  employeeSignatureSha256?: string;
  consentAccepted?: boolean;
  signedPdfSha256?: string;
  managerName?: string;
  managerSignedAt?: Date;
  managerIp?: string;
  managerUserAgent?: string;
  managerNote?: string;
  requiresCountersign: boolean;
}
