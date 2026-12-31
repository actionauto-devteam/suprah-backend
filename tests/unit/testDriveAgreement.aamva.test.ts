import { parseAamvaBarcode } from '../../src/services/testDriveAgreement/aamva';

const SAMPLE = [
  'ANSI 636026080102DL00410288ZA03290015DL',
  'DAQD1234567',
  'DCSLee',
  'DACJordan',
  'DADQ',
  'DBB04121990',
  'DBA04122029',
  'DAG100 Main St',
  'DAILehi',
  'DAJUT',
  'DAK840431234',
].join('\n');

describe('AAMVA license barcode parsing', () => {
  it('reads synthetic barcode fields and converts dates', () => {
    const parsed = parseAamvaBarcode(SAMPLE);
    expect(parsed).toMatchObject({
      firstName: 'Jordan',
      lastName: 'Lee',
      licenseNumber: 'D1234567',
      licenseState: 'UT',
      dateOfBirth: '1990-04-12',
      licenseExpiration: '2029-04-12',
      street: '100 Main St',
      city: 'Lehi',
      postalCode: '84043',
    });
  });

  it('returns null when the text is not a license barcode', () => {
    expect(parseAamvaBarcode('not a barcode')).toBeNull();
  });
});
