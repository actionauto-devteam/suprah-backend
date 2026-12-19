import fs from 'fs';
import path from 'path';
import { parseADF } from '../../src/utils/adfParser';
import {
  CREDIT_APP_RULES,
  chooseCreditAppLead,
  dealersCloudCreditAppDealsEnabled,
  detectDealersCloudCreditApp,
  matchStaffByName,
  prepareDealersCloudCreditApp,
  redactSensitiveCreditText,
} from '../../src/services/dealersCloud/creditAppDetection';

const fixture = (name: string) => fs.readFileSync(path.join(__dirname, '../fixtures/dealerscloud', name), 'utf8');

const STAFF = [
  { id: 'lj', name: 'Leonardo Filadoro', email: 'lj@example.com' },
  { id: 'randall', name: 'Randall Brooks', email: 'randall@example.com' },
  { id: 'beth', name: 'Beth Carter', email: 'beth@example.com' },
  { id: 'beth2', name: 'Beth Nolan', email: 'beth.nolan@example.com' },
  { id: 'krizza', name: 'Krizza Pepito', email: 'krizza@example.com' },
  { id: 'andre', name: 'Andre Mendes', email: 'andre@example.com' },
];

describe('DealersCloud credit app detection', () => {
  const saved = process.env.DEALERS_CLOUD_CREDIT_APP_DEALS;

  afterEach(() => {
    if (saved === undefined) delete process.env.DEALERS_CLOUD_CREDIT_APP_DEALS;
    else process.env.DEALERS_CLOUD_CREDIT_APP_DEALS = saved;
  });

  it('keeps the rules in a list another signal can be added to', () => {
    expect(CREDIT_APP_RULES.map((rule) => rule.id)).toEqual([
      'provider_credit_application',
      'labeled_credit_application',
      'cargurus_credit_app_digital_deal',
    ]);
  });

  it('recognizes a Credit Application provider and keeps the DealersCloud id and salesperson', async () => {
    const parsed = await parseADF(fixture('credit-application.adf.xml'));
    expect(parsed).toMatchObject({
      firstName: 'Jane',
      lastName: 'Doe',
      email: 'jane.doe@example.com',
      phone: '801-555-0148',
      provider: 'Credit Application',
      leadType: 'Credit Application',
      salespersonName: 'LJ',
      dealersCloudProspectId: '6366807',
      dealersCloudProspectSource: 'DealersCloud',
      providerInquiryId: 'CG-1001',
      vehicle: expect.objectContaining({ vin: '1HGBH41JXMN109186', stock: 'T2201' }),
    });
    expect(detectDealersCloudCreditApp({
      provider: parsed?.provider,
      source: parsed?.source,
      leadType: parsed?.leadType,
      comments: parsed?.comments,
    })).toEqual({ matched: true, ruleId: 'provider_credit_application' });
    expect(JSON.stringify(parsed)).not.toContain('999-99-9999');
    expect(JSON.stringify(parsed)).not.toContain('D9999999');
    expect(JSON.stringify(parsed)).not.toContain('1980-01-02');
  });

  it('recognizes a CarGurus Vehicle Lead whose subject is Credit App - Digital Deal', async () => {
    const parsed = await parseADF(fixture('cargurus-digital-deal.adf.xml'));
    expect(parsed?.leadType).toBe('Vehicle Lead');
    expect(parsed?.provider).toBe('CarGurus');
    expect(parsed?.salespersonName).toBe('Leonardo Filadoro');
    const subject = 'CarGurus - Credit App - Digital Deal - 2024 Honda Civic';
    expect(detectDealersCloudCreditApp({
      provider: parsed?.provider,
      leadType: parsed?.leadType,
      subject,
      comments: parsed?.comments,
    })).toEqual({ matched: true, ruleId: 'cargurus_credit_app_digital_deal' });
  });

  it('does not treat an ordinary vehicle lead as a credit app', async () => {
    const parsed = await parseADF(fixture('vehicle-lead.adf.xml'));
    expect(detectDealersCloudCreditApp({
      provider: parsed?.provider,
      leadType: parsed?.leadType,
      subject: 'CarGurus - 2021 Ford F-150',
      comments: parsed?.comments,
    })).toEqual({ matched: false });
    expect(parsed?.salespersonName).toBeUndefined();
    expect(parsed?.dealersCloudProspectId).toBeUndefined();
  });

  it('recognizes a labeled lead type in the email preface', () => {
    expect(detectDealersCloudCreditApp({
      provider: 'DealersCloud',
      leadType: 'Sales Lead',
      preface: 'Lead Type: Credit Application',
    })).toEqual({ matched: true, ruleId: 'labeled_credit_application' });
  });

  it('redacts credit-file values and leaves the phone and VIN', () => {
    const text = 'SSN: 123-45-6789 DOB: 01/02/1980 Monthly income: $4,200 Driver\'s License: D1234567 VIN 1HGBH41JXMN109186 phone 801-555-0148';
    const redacted = redactSensitiveCreditText(text);
    expect(redacted).not.toContain('123-45-6789');
    expect(redacted).not.toContain('01/02/1980');
    expect(redacted).not.toContain('4,200');
    expect(redacted).not.toContain('D1234567');
    expect(redacted).toContain('1HGBH41JXMN109186');
    expect(redacted).toContain('801-555-0148');
    expect(redacted).toContain('[redacted]');
  });

  it('prepares a DealersCloud lead draft only when the flag is on', async () => {
    const parsed = await parseADF(fixture('credit-application.adf.xml'));
    expect(parsed).toBeTruthy();
    delete process.env.DEALERS_CLOUD_CREDIT_APP_DEALS;
    expect(dealersCloudCreditAppDealsEnabled()).toBe(true);
    for (const off of ['false', '0', 'off', 'no']) {
      process.env.DEALERS_CLOUD_CREDIT_APP_DEALS = off;
      expect(dealersCloudCreditAppDealsEnabled()).toBe(false);
      expect(prepareDealersCloudCreditApp({ adf: parsed!, body: fixture('credit-application.adf.xml') })).toBeNull();
    }

    process.env.DEALERS_CLOUD_CREDIT_APP_DEALS = 'true';
    const prepared = prepareDealersCloudCreditApp({
      adf: parsed!,
      subject: 'Credit Application',
      body: fixture('credit-application.adf.xml'),
    });
    expect(prepared?.sourceProvider).toBe('DealersCloud');
    expect(prepared?.salespersonName).toBe('LJ');
    expect(prepared?.ref).toMatchObject({ id: '6366807', source: 'DealersCloud', provider: 'Credit Application' });
    expect(prepared?.leadDraft.labels).toEqual(['Credit Application']);
    const stored = JSON.stringify(prepared);
    expect(stored).not.toContain('123-45-6789');
    expect(stored).not.toContain('999-99-9999');
    expect(stored).not.toContain('01/02/1980');
    expect(stored).not.toContain('4,200');
    expect(stored).not.toContain('D1234567');
    expect(stored).not.toContain('D9999999');
    expect(stored).toContain('801-555-0148');
    expect(stored).toContain('1HGBH41JXMN109186');
  });

  it('keeps a co-applicant relationship and drops credit-file values', async () => {
    process.env.DEALERS_CLOUD_CREDIT_APP_DEALS = 'true';
    const parsed = await parseADF(fixture('co-applicant-credit-app.adf.xml'));
    expect(parsed?.firstName).toBe('Riley');
    expect(parsed?.lastName).toBe('Nguyen');
    expect(parsed?.email).toBe('family@example.com');
    expect(parsed?.coApplicants).toEqual([
      expect.objectContaining({
        firstName: 'Jordan',
        lastName: 'Nguyen',
        email: 'family@example.com',
        phone: '801-555-0161',
      }),
    ]);
    const prepared = prepareDealersCloudCreditApp({
      adf: parsed!,
      body: fixture('co-applicant-credit-app.adf.xml'),
    });
    expect(prepared?.leadDraft.coApplicants).toEqual([
      {
        firstName: 'Jordan',
        lastName: 'Nguyen',
        email: 'family@example.com',
        phone: '801-555-0161',
        relationship: 'co-applicant',
      },
    ]);
    const stored = JSON.stringify(prepared);
    expect(stored).not.toContain('123-45-6789');
    expect(stored).not.toContain('999-99-9999');
    expect(stored).not.toContain('03/04/1991');
    expect(stored).not.toContain('5,100');
    expect(stored).not.toContain('D5551212');
    expect(prepared?.leadDraft.coApplicants).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ grossMonthlyIncome: expect.anything() })]),
    );
  });
});

describe('credit app lead name matching', () => {
  const jane = { leadId: 'jane', firstName: 'Jane', lastName: 'Doe', createdAt: '2026-12-01T00:00:00Z' };
  const other = { leadId: 'other', firstName: 'Alex', lastName: 'Kim', createdAt: '2026-12-10T00:00:00Z' };

  it('attaches when the email matches and the name matches, preferring the newest match', () => {
    const older = { ...jane, leadId: 'older', createdAt: '2026-11-01T00:00:00Z' };
    expect(chooseCreditAppLead({ firstName: 'Jane', lastName: 'Doe' }, [older, other, jane])).toEqual({
      action: 'append',
      leadId: 'jane',
    });
  });

  it('sends a different name on the same email or phone to review', () => {
    expect(chooseCreditAppLead({ firstName: 'Jane', lastName: 'Doe' }, [other])).toEqual({
      action: 'review',
      reason: 'contact_name_mismatch',
    });
  });

  it('does not treat a missing lead name as a different person', () => {
    expect(chooseCreditAppLead({ firstName: 'Jane', lastName: 'Doe' }, [
      { leadId: 'blank', firstName: 'Unknown', lastName: '' },
    ])).toEqual({ action: 'keep' });
  });

  it('matches a first name when the lead has no last name', () => {
    expect(chooseCreditAppLead({ firstName: 'Jane', lastName: 'Doe' }, [
      { leadId: 'first', firstName: 'Jane', lastName: '' },
    ])).toEqual({ action: 'append', leadId: 'first' });
  });

  it('does not merge co-applicants who share a family email onto someone else\'s lead', () => {
    const family = { leadId: 'family', firstName: 'Casey', lastName: 'Nguyen', createdAt: '2026-12-01T00:00:00Z' };
    expect(chooseCreditAppLead({ firstName: 'Riley', lastName: 'Nguyen' }, [family])).toEqual({
      action: 'review',
      reason: 'contact_name_mismatch',
    });
    expect(chooseCreditAppLead({ firstName: 'Jordan', lastName: 'Nguyen' }, [family])).toEqual({
      action: 'review',
      reason: 'contact_name_mismatch',
    });
  });
});

describe('DealersCloud salesperson mapping', () => {
  it('maps an alias and a normalized full name', () => {
    expect(matchStaffByName('LJ', STAFF)).toEqual({ status: 'matched', id: 'lj', name: 'Leonardo Filadoro' });
    expect(matchStaffByName('l.j.', STAFF)).toEqual({ status: 'matched', id: 'lj', name: 'Leonardo Filadoro' });
    expect(matchStaffByName('leonardo filadoro', STAFF)).toEqual({ status: 'matched', id: 'lj', name: 'Leonardo Filadoro' });
  });

  it('maps a unique first name and refuses an ambiguous or unknown name', () => {
    expect(matchStaffByName('Randall', STAFF)).toEqual({ status: 'matched', id: 'randall', name: 'Randall Brooks' });
    expect(matchStaffByName('Krizza', STAFF)).toEqual({ status: 'matched', id: 'krizza', name: 'Krizza Pepito' });
    expect(matchStaffByName('Beth', STAFF)).toEqual({ status: 'unmatched', reason: 'ambiguous' });
    expect(matchStaffByName('Not A Person', STAFF)).toEqual({ status: 'unmatched', reason: 'no_match' });
    expect(matchStaffByName('LJ', [])).toEqual({ status: 'unmatched', reason: 'alias_unmapped' });
    expect(matchStaffByName('', STAFF)).toEqual({ status: 'unmatched', reason: 'blank' });
  });
});
