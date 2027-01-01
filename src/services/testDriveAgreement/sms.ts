import { sendManualLeadSms } from '../../controllers/communication.controller';
import type { OutgoingTextFile } from '../textMedia.service';
import type { TestDriveLocationSnapshot, TestDriveVehicleSnapshot } from '../../models/TestDriveAgreement.model';
import { listingUrlOf } from './listing';
import { vehicleLabel } from './vehicle';

function firstNameOf(value: unknown): string {
  return String(value || '').trim().split(/\s+/)[0] || 'there';
}

export function listingLine(vehicle: TestDriveVehicleSnapshot): string {
  const label = vehicleLabel(vehicle) || 'Vehicle';
  const link = listingUrlOf(vehicle);
  return link ? `${label}: ${link}` : label;
}

export function buildTestDriveAgreementSmsBody(params: {
  customerFirstName: string;
  dealershipName: string;
  signingUrl: string;
}): string {
  const first = firstNameOf(params.customerFirstName);
  const dealership = String(params.dealershipName || 'Your dealership').trim() || 'Your dealership';
  return `Hi ${first}, ${dealership} sent you a test drive agreement to review and sign: ${params.signingUrl}`;
}

export function buildSignedCopySmsBody(params: {
  customerFirstName: string;
  copyUrl: string;
  agentName: string;
  location?: TestDriveLocationSnapshot | null;
  vehicles: TestDriveVehicleSnapshot[];
}): string {
  const first = firstNameOf(params.customerFirstName);
  const agent = String(params.agentName || 'your sales agent').trim() || 'your sales agent';
  const store = String(params.location?.name || 'the dealership').trim() || 'the dealership';
  const address = String(params.location?.fullAddress || '').trim();
  const place = address ? `${store}, ${address}` : store;
  const listings = params.vehicles.map(listingLine).filter(Boolean);
  const listingText = listings.length ? ` ${listings.join(' ')}` : '';
  return `Hi ${first}, thanks for signing your test drive agreement. You test drove with ${agent} at ${place}.${listingText} View or download your copy: ${params.copyUrl}`;
}

export function buildVehiclePhotoSmsBody(vehicle: TestDriveVehicleSnapshot): string {
  const label = vehicleLabel(vehicle) || 'vehicle';
  const link = listingUrlOf(vehicle);
  return link
    ? `Here is the ${label} from your test drive. ${link}`
    : `Here is the ${label} from your test drive.`;
}

export function buildAddendumSigningSmsBody(params: {
  customerFirstName: string;
  dealershipName: string;
  vehicle: TestDriveVehicleSnapshot;
  signingUrl: string;
}): string {
  const first = firstNameOf(params.customerFirstName);
  const dealership = String(params.dealershipName || 'Your dealership').trim() || 'Your dealership';
  const label = vehicleLabel(params.vehicle) || 'another vehicle';
  return `Hi ${first}, ${dealership} added the ${label} to your test drive. Please confirm the same terms apply and sign: ${params.signingUrl}`;
}

export function buildAddendumSignedSmsBody(params: {
  customerFirstName: string;
  copyUrl: string;
  vehicle: TestDriveVehicleSnapshot;
}): string {
  const first = firstNameOf(params.customerFirstName);
  const label = vehicleLabel(params.vehicle) || 'the added vehicle';
  const link = listingUrlOf(params.vehicle);
  const listing = link ? ` ${label}: ${link}` : ` ${label}`;
  return `Hi ${first}, thanks for signing the addendum for the ${label}.${listing} View or download the addendum: ${params.copyUrl}`;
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
  files?: OutgoingTextFile[];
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
    files: params.files,
  });
}
