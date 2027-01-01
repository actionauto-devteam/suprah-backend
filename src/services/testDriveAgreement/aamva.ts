export interface AamvaFields {
  firstName: string;
  middleName: string;
  lastName: string;
  street: string;
  city: string;
  state: string;
  postalCode: string;
  dateOfBirth: string;
  licenseNumber: string;
  licenseState: string;
  licenseExpiration: string;
}

function field(raw: string, code: string): string {
  const match = raw.match(new RegExp(`${code}([^\\n\\r]*)`));
  return String(match?.[1] || '').replace(/\s+/g, ' ').trim();
}

function aamvaDate(value: string): string {
  const digits = value.replace(/\D/g, '');
  if (digits.length !== 8) return '';
  const month = digits.slice(0, 2);
  const day = digits.slice(2, 4);
  const year = digits.slice(4, 8);
  if (Number(month) < 1 || Number(month) > 12 || Number(day) < 1 || Number(day) > 31) return '';
  return `${year}-${month}-${day}`;
}

function zipOf(value: string): string {
  const digits = value.replace(/\D/g, '');
  if (digits.length >= 5) return digits.slice(0, 5);
  return '';
}

export function parseAamvaBarcode(raw: unknown): AamvaFields | null {
  const text = String(raw || '');
  if (!/ANSI |AAMVA|DAQ|DCS|DAC/i.test(text)) return null;
  const firstName = field(text, 'DAC') || field(text, 'DCT').split(' ')[0] || '';
  const middleName = field(text, 'DAD');
  const lastName = field(text, 'DCS') || field(text, 'DAB');
  const street = field(text, 'DAG');
  const city = field(text, 'DAI');
  const state = (field(text, 'DAJ') || '').toUpperCase().slice(0, 2);
  const postalCode = zipOf(field(text, 'DAK'));
  const dateOfBirth = aamvaDate(field(text, 'DBB'));
  const licenseNumber = field(text, 'DAQ').toUpperCase();
  const licenseExpiration = aamvaDate(field(text, 'DBA'));
  if (!firstName && !lastName && !licenseNumber) return null;
  return {
    firstName,
    middleName,
    lastName,
    street,
    city,
    state,
    postalCode,
    dateOfBirth,
    licenseNumber,
    licenseState: state,
    licenseExpiration,
  };
}
