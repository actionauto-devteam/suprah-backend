import { BuiltInTemplateSpec, PolicySection } from './types';

const ONBOARDING_POLICIES_EN: PolicySection[] = [
  { id: 'welcome', title: 'Welcome, photo use, and driving consent', pages: [3, 4] },
  { id: 'nda', title: 'Employee Confidentiality & Non-Disclosure Agreement', pages: [5, 6, 7] },
  { id: 'attendance', title: 'Attendance Policy', pages: [8] },
  { id: 'overtime-lunch', title: 'Overtime and Lunch Policy', pages: [9] },
  { id: 'life360', title: 'Life 360 App Policy', pages: [10] },
  { id: 'dealer-plate', title: 'Dealer Plate Policy', pages: [11] },
  { id: 'performance-vehicle', title: 'Performance Vehicle Policy', pages: [12] },
  { id: 'key-replacement', title: 'Key Replacement Policy', pages: [13] },
  { id: 'unauthorized-use', title: 'Policy on Unauthorized Use of Company Vehicles', pages: [14] },
  { id: 'i9', title: 'USCIS Form I-9', pages: [15, 16, 17, 18] },
  { id: 'w4', title: 'IRS Form W-4', pages: [19, 20, 21, 22] },
];

const ONBOARDING_POLICIES_ES: PolicySection[] = [
  { id: 'welcome', title: 'Bienvenida, uso de foto y consentimiento de manejo', pages: [3, 4] },
  { id: 'nda', title: 'Acuerdo de Confidencialidad y No Divulgación', pages: [5, 6, 7] },
  { id: 'attendance', title: 'Política de Asistencia', pages: [8] },
  { id: 'overtime-lunch', title: 'Política de Horas Extra y Almuerzo', pages: [9] },
  { id: 'life360', title: 'Política de la Aplicación Life 360', pages: [10] },
  { id: 'dealer-plate', title: 'Política de Placa de Concesionario', pages: [11] },
  { id: 'performance-vehicle', title: 'Política de Vehículos de Alto Rendimiento', pages: [12] },
  { id: 'key-replacement', title: 'Política de Reemplazo de Llaves', pages: [13] },
  { id: 'unauthorized-use', title: 'Política sobre el Uso No Autorizado de Vehículos', pages: [14] },
  { id: 'i9', title: 'Formulario I-9', pages: [15, 16, 17, 18] },
  { id: 'w4', title: 'Formulario W-4', pages: [19, 20, 21, 22] },
];

const SALES_POLICIES: PolicySection[] = [
  { id: 'welcome', title: 'Welcome, photo use, and driving consent', pages: [4, 5] },
  { id: 'nda', title: 'Employee Confidentiality & Non-Disclosure Agreement', pages: [6, 7, 8] },
  { id: 'customer-fee', title: 'Customer Fee Disclosure Policy', pages: [9, 10] },
  { id: 'attendance', title: 'Attendance Policy', pages: [11] },
  { id: 'performance-vehicle', title: 'Performance Vehicle Policy', pages: [12] },
  { id: 'daily-expectations', title: 'Daily Expectations / Non-Negotiables', pages: [13, 14, 15] },
  { id: 'key-replacement', title: 'Key Replacement Policy', pages: [16] },
  { id: 'unauthorized-use', title: 'Policy on Unauthorized Use of Company Vehicles', pages: [17] },
  { id: 'i9', title: 'USCIS Form I-9', pages: [18, 19, 20, 21] },
  { id: 'w4', title: 'IRS Form W-4', pages: [22, 23, 24, 25] },
  { id: 'tc-303', title: 'Utah TC-303 Motor Vehicle Salesperson License Application', pages: [26, 27] },
  { id: 'tc-257', title: 'Utah TC-257 / BCI Criminal History Release', pages: [28] },
];

const PH_POLICIES: PolicySection[] = [
  { id: 'location-sharing', title: 'Suprah Location Sharing Acknowledgment & Consent', pages: [1, 2] },
  { id: 'philippine-conduct', title: 'Professional Conduct and Solicitation Policy — Philippine Online Team', pages: [3, 4, 5] },
];

export const BUILTIN_TEMPLATES: BuiltInTemplateSpec[] = [
  {
    filename: '01-new-hire-onboarding-packet-spanish.pdf',
    slug: 'new-hire-onboarding-packet-spanish',
    title: 'New Hire Onboarding Packet (Spanish)',
    description: 'Spanish new-hire packet covering payroll, policies, I-9, and W-4.',
    category: 'onboarding',
    targetAudience: 'utah',
    requiresCountersign: true,
    sha256: '44b3079cb9b7c5b34337df9c8aeb87ba94f184798a1fb526fa7ab49ffed57346',
    pageCount: 22,
    policySections: ONBOARDING_POLICIES_ES,
  },
  {
    filename: '02-new-hire-onboarding-packet-english.pdf',
    slug: 'new-hire-onboarding-packet-english',
    title: 'New Hire Onboarding Packet (English)',
    description: 'English new-hire packet covering payroll, policies, I-9, and W-4.',
    category: 'onboarding',
    targetAudience: 'utah',
    requiresCountersign: true,
    sha256: '1979712a8ff7019e69204d76cb9d7b85a5a7804ecbd69cf093d6f77239ad856f',
    pageCount: 22,
    policySections: ONBOARDING_POLICIES_EN,
  },
  {
    filename: '04-new-hire-sales-packet-with-utah-salesperson-license.pdf',
    slug: 'new-hire-sales-packet-utah-license',
    title: 'Sales New Hire Packet with Utah Salesperson License',
    description: 'Sales onboarding packet including Utah TC-303 and TC-257 licensing forms.',
    category: 'sales_onboarding',
    targetAudience: 'sales',
    requiresCountersign: true,
    sha256: 'ea04eb5d001976436532666a07d2f5511d1633eac42dbe0c8dbe3460ada598d7',
    pageCount: 28,
    policySections: SALES_POLICIES,
  },
  {
    filename: '05-location-sharing-consent-and-philippine-conduct-policy.pdf',
    slug: 'location-sharing-philippine-conduct-policy',
    title: 'Location Sharing Consent & Philippine Conduct Policy',
    description: 'Location sharing acknowledgment and Philippine Online Team conduct policy.',
    category: 'policy',
    targetAudience: 'philippines',
    requiresCountersign: true,
    sha256: '005027456a5807618f95958694c260e8c3e393c4035c5de92320d2abb9e0736f',
    pageCount: 5,
    policySections: PH_POLICIES,
  },
];

export const PAGE1_NEW_HIRE_LABELS: Array<{
  label: string;
  canonicalKey?: import('./types').CanonicalKey;
  sensitive?: boolean;
  required?: boolean;
  type?: 'text' | 'signature' | 'date';
  stepGroup: import('./types').StepGroup;
}> = [
  { label: 'First name', canonicalKey: 'firstName', required: true, stepGroup: 'personal' },
  { label: 'Last name', canonicalKey: 'lastName', required: true, stepGroup: 'personal' },
  { label: 'Date of birth', canonicalKey: 'dob', required: true, type: 'date', stepGroup: 'personal' },
  { label: 'Social Security Number', canonicalKey: 'ssn', sensitive: true, required: true, stepGroup: 'personal' },
  { label: 'Full address including city and ZIP', canonicalKey: 'streetAddress', required: true, stepGroup: 'personal' },
  { label: 'Phone number', canonicalKey: 'phone', required: true, stepGroup: 'personal' },
  { label: 'Email', canonicalKey: 'email', required: true, stepGroup: 'personal' },
  { label: 'Emergency contact name and relationship', canonicalKey: 'emergencyContactName', required: true, stepGroup: 'personal' },
  { label: 'Emergency contact phone', canonicalKey: 'emergencyContactPhone', required: true, stepGroup: 'personal' },
  { label: 'Emergency contact email', canonicalKey: 'emergencyContactEmail', stepGroup: 'personal' },
  { label: 'Tax filing status (single or married)', required: true, stepGroup: 'payroll_tax' },
  { label: 'Dependents claimed', stepGroup: 'payroll_tax' },
  { label: 'Direct deposit (or write Checks Only)', required: true, stepGroup: 'payroll_tax' },
  { label: 'Routing number', canonicalKey: 'routingNumber', sensitive: true, stepGroup: 'payroll_tax' },
  { label: 'Account number', canonicalKey: 'accountNumber', sensitive: true, stepGroup: 'payroll_tax' },
  { label: 'Bank name', canonicalKey: 'bankName', stepGroup: 'payroll_tax' },
  { label: 'Signature', required: true, type: 'signature', stepGroup: 'personal' },
  { label: 'Date', canonicalKey: 'signedDate', required: true, type: 'date', stepGroup: 'personal' },
];
