import {
  guardCustomerOutboundText,
  customerAskedForCarfax,
  extractCarfaxLink,
} from '../../src/utils/aiCustomerOutboundGuard';

describe('customer outbound Carfax and internal-content guard', () => {
  it('never volunteers history when the customer did not ask', () => {
    const result = guardCustomerOutboundText(
      'This one is a clean local trade. The Carfax shows a minor accident in 2021. Want to come see it tomorrow?',
      { customerText: 'Is the Camry still available?' },
    );
    expect(result.action).toBe('strip');
    expect(result.text.toLowerCase()).not.toContain('carfax');
    expect(result.text.toLowerCase()).not.toContain('accident');
    expect(result.withheldDetails.join(' ')).toMatch(/accident/i);
  });

  it('sends only the Carfax link when the customer asks for the Carfax', () => {
    const result = guardCustomerOutboundText(
      'Here is the Carfax: https://www.carfax.com/vehicle/1HGCM82633A004352. It lists a minor accident and the trim decodes as XSE not LE.',
      {
        customerText: 'Can you send me the Carfax?',
        carfaxLink: 'https://www.carfax.com/vehicle/1HGCM82633A004352',
      },
    );
    expect(result.text).toBe('https://www.carfax.com/vehicle/1HGCM82633A004352');
    expect(result.text.toLowerCase()).not.toContain('accident');
    expect(result.text).not.toMatch(/XSE|LE vs/i);
    expect(result.withheldDetails.join(' ')).toMatch(/accident|XSE|trim/i);
  });

  it('holds a Carfax request when no link is available', () => {
    const result = guardCustomerOutboundText(
      'The Carfax shows two owners and a clean history.',
      { customerText: 'Can I get the Carfax?' },
    );
    expect(result.action).toBe('hold');
    expect(result.text).toBe('');
  });

  it('answers an accident question briefly and steers back to an appointment', () => {
    const result = guardCustomerOutboundText(
      'No accidents are reported on this one.',
      { customerText: 'Has this car been in an accident?' },
    );
    expect(result.action).toBe('strip');
    expect(result.text).toMatch(/No accidents are reported/i);
    expect(result.text).toMatch(/come see it/i);
  });

  it('strips a damage-history list even when the customer asked about damage', () => {
    const result = guardCustomerOutboundText(
      'There was a front collision, then paint damage, and a later accident on the Carfax. It still drives well. Want to come see it tomorrow?',
      { customerText: 'Any damage on this car?' },
    );
    expect(result.text.toLowerCase()).not.toContain('collision');
    expect(result.text).toMatch(/come see it tomorrow/i);
    expect(result.withheldDetails.join(' ')).toMatch(/collision/i);
  });

  it('never sends a trim-decode mismatch to the customer', () => {
    const result = guardCustomerOutboundText(
      'The listing says LE but the VIN decode says XSE. Want to come see it today?',
      { customerText: 'What trim is this?' },
    );
    expect(result.text).not.toMatch(/XSE|decode/i);
    expect(result.withheldDetails.join(' ')).toMatch(/XSE|decode/i);
  });

  it('strips internal phrases and holds when nothing customer-safe remains', () => {
    const stripped = guardCustomerOutboundText(
      'We are open until 6 today. Team MT call tomorrow, internal note for the rep.',
      { customerText: 'What are your hours?' },
    );
    expect(stripped.action).toBe('strip');
    expect(stripped.text).toMatch(/open until 6/i);
    expect(stripped.text.toLowerCase()).not.toContain('team mt');
    expect(stripped.text.toLowerCase()).not.toContain('internal');

    const held = guardCustomerOutboundText('Team MT call tomorrow. Internal note: Anna is paused.', {
      customerText: 'Are you a real person???',
    });
    expect(held.action).toBe('hold');
  });

  it('detects a Carfax ask and extracts a link', () => {
    expect(customerAskedForCarfax('Please send the Carfax')).toBe(true);
    expect(extractCarfaxLink('see www.carfax.com/VehicleHistory/abc')).toBe('https://www.carfax.com/VehicleHistory/abc');
  });
});
