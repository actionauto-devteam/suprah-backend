import { PDFDocument } from 'pdf-lib';
import { EmployeeDocumentField, PolicySection } from './types';
import { presentPacketFields } from './packetFields';

export interface PacketPageLayout {
  page: number;
  width: number;
  height: number;
  kind: 'form' | 'policy' | 'signature';
  title: string;
}

export interface PacketLayout {
  pageCount: number;
  pages: PacketPageLayout[];
  policyPages: number[];
  formPages: number[];
  acknowledgePages: number[];
}

function pageHaystack(fields: EmployeeDocumentField[], page: number): string {
  return fields
    .filter((field) => field.page === page)
    .map((field) => `${field.name} ${field.label} ${field.pdfName}`)
    .join(' ')
    .toLowerCase();
}

function isSignatureOnlyPage(fields: EmployeeDocumentField[], page: number): boolean {
  const pageFields = fields.filter((field) => field.page === page);
  if (!pageFields.length) return false;
  return pageFields.every((field) => (
    field.type === 'signature'
    || field.canonicalKey === 'signedDate'
    || field.canonicalKey === 'fullName'
    || /signature|sign date|signed date/.test(`${field.label} ${field.name}`.toLowerCase())
  ));
}

function isFormPage(fields: EmployeeDocumentField[], page: number): boolean {
  const presented = presentPacketFields(fields).filter((field) => field.page === page);
  return presented.some((field) => (
    field.role === 'employee'
    && field.type !== 'signature'
    && field.canonicalKey !== 'signedDate'
    && !field.hidden
  ));
}

function titleForPage(fields: EmployeeDocumentField[], page: number, kind: PacketPageLayout['kind']): string {
  const haystack = pageHaystack(fields, page);
  if (/(w-4|withhold|f1_01|filing status)/.test(haystack)) return `Page ${page}: IRS Form W-4`;
  if (/(i-9|citizen|uscis|cb_1)/.test(haystack)) return `Page ${page}: Form I-9`;
  if (/(background|mvr)/.test(haystack)) return `Page ${page}: Background check consent`;
  if (/(direct deposit|bank|first name|new hire)/.test(haystack)) return `Page ${page}: New hire information`;
  if (kind === 'policy') return `Page ${page}: Policy`;
  if (kind === 'signature') return `Page ${page}: Signature`;
  return `Page ${page}`;
}

export async function buildPacketLayout(
  pdfBytes: Buffer,
  fields: EmployeeDocumentField[],
): Promise<PacketLayout> {
  const pdf = await PDFDocument.load(pdfBytes, { ignoreEncryption: true });
  const pages: PacketPageLayout[] = pdf.getPages().map((pdfPage, index) => {
    const page = index + 1;
    const size = pdfPage.getSize();
    let kind: PacketPageLayout['kind'] = 'policy';
    if (isFormPage(fields, page)) kind = 'form';
    else if (isSignatureOnlyPage(fields, page)) kind = 'signature';
    return {
      page,
      width: size.width,
      height: size.height,
      kind,
      title: titleForPage(fields, page, kind),
    };
  });
  const policyPages = pages.filter((page) => page.kind === 'policy').map((page) => page.page);
  const formPages = pages.filter((page) => page.kind !== 'policy').map((page) => page.page);
  return {
    pageCount: pages.length,
    pages,
    policyPages,
    formPages,
    acknowledgePages: policyPages,
  };
}

export function policySectionsFromLayout(layout: PacketLayout): PolicySection[] {
  const sections: PolicySection[] = [];
  let current: PolicySection | null = null;
  for (const page of layout.pages.filter((item) => item.kind === 'policy')) {
    if (current && current.pages[current.pages.length - 1] === page.page - 1 && current.title.replace(/ \(continued\)$/, '') === page.title.replace(/^Page \d+: /, 'Page: ')) {
      current.pages.push(page.page);
      continue;
    }
    current = {
      id: `policy_page_${page.page}`,
      title: page.title,
      pages: [page.page],
      summary: 'Read this policy page in full before you acknowledge it.',
    };
    sections.push(current);
  }
  return sections;
}

export async function extractPdfPage(pdfBytes: Buffer, pageNumber: number): Promise<Buffer> {
  const source = await PDFDocument.load(pdfBytes, { ignoreEncryption: true });
  if (pageNumber < 1 || pageNumber > source.getPageCount()) {
    throw new Error('Page not found');
  }
  const out = await PDFDocument.create();
  const [copied] = await out.copyPages(source, [pageNumber - 1]);
  out.addPage(copied);
  return Buffer.from(await out.save());
}
