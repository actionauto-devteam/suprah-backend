import { sendManualLeadSms } from '../../controllers/communication.controller';

export function buildTestDriveAgreementSmsBody(params: {
  customerFirstName: string;
  dealershipName: string;
  signingUrl: string;
}): string {
  const first = String(params.customerFirstName || '').trim().split(/\s+/)[0] || 'there';
  const dealership = String(params.dealershipName || 'Your dealership').trim() || 'Your dealership';
  return `Hi ${first}, ${dealership} sent you a test drive agreement to review and sign: ${params.signingUrl}`;
}

export async function sendTestDriveAgreementSms(params: {
  orgId: string;
  user: { userId?: unknown; name?: string; email?: string };
  leadId: string;
  toPhone: string;
  body: string;
  customerName?: string;
  clientRequestId?: unknown;
  ipAddress?: string;
}) {
  return sendManualLeadSms({
    orgId: params.orgId,
    user: params.user as any,
    toPhone: params.toPhone,
    body: params.body,
    customerName: params.customerName,
    leadId: params.leadId,
    clientRequestId: params.clientRequestId,
    ipAddress: params.ipAddress,
  });
}
