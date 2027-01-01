/**
 * Test-drive agreement disclosure. Counsel can revise the template and version
 * here. Every signed record stores the exact rendered text the customer
 * acknowledged, with {Dealership Name} replaced by the lead organization's name.
 */
export const TEST_DRIVE_DISCLOSURE_VERSION = '2026.12.2';

export const TEST_DRIVE_DISCLOSURE_PLACEHOLDER = '{Dealership Name}';

/** Maximum stored/rendered disclosure length, including a long dealership name. */
export const TEST_DRIVE_DISCLOSURE_MAX_CHARS = 20_000;

export const TEST_DRIVE_DISCLOSURE_TEMPLATE = `TEST DRIVE AGREEMENT, RELEASE OF LIABILITY, AND INDEMNIFICATION

In consideration of {Dealership Name}, together with its owners, officers, employees, agents, affiliates, successors, and assigns (collectively, the "Dealership"), permitting me to test drive each vehicle identified above (each, a "Vehicle"), I, the undersigned ("Driver"), agree as follows:

1. Driver Qualifications. I represent and warrant that I hold a valid, unexpired driver's license, that my driving privileges are not suspended or revoked, that I am not under the influence of alcohol, drugs, or any medication that may impair my ability to drive, and that all information I have provided is true and complete.

2. Authorized Use. I am the only person authorized to drive the Vehicle. I will operate it safely and lawfully, obey all traffic laws, follow any route or time limits given by the Dealership, and return the Vehicle promptly in the same condition in which I received it. I will not use a handheld device while driving, race, drive recklessly or off-road, tow anything, or carry more passengers than there are seat belts. The Dealership may end the test drive at any time.

3. Assumption of Risk. I understand that driving involves inherent risks, including collision, property damage, personal injury, and death. I voluntarily assume all such risks arising from the test drive, for myself and any passengers I bring.

4. Full Responsibility for Damage and Loss. I accept full and complete responsibility and liability for any and all damage, loss, theft, collision, or accident involving the Vehicle or any other person or property that occurs while the Vehicle is in my possession or control, regardless of fault, to the fullest extent permitted by law. This includes the cost of repair or replacement, towing, storage, diminished value, loss of use, and any insurance deductible.

5. Insurance. I represent that I maintain valid automobile liability insurance. I agree that my insurance will provide primary coverage for any claim arising from the test drive, and that any insurance carried by the Dealership will apply only as excess coverage, to the extent permitted by law and the applicable policies. I authorize the Dealership to submit claims to my insurer. My personal responsibility under this Agreement is not limited by the existence, terms, limits, exclusions, or denial of any insurance coverage, and I remain personally liable for all amounts not paid by insurance.

6. Fines and Citations. I am solely responsible for all traffic and parking citations, tolls, fines, penalties, and impound fees incurred during the test drive.

7. Accidents. I will immediately notify the Dealership and, where required, law enforcement of any accident, damage, or incident, and I will cooperate fully in any investigation or claim.

8. Release and Waiver. To the fullest extent permitted by law, I release, waive, and discharge the Dealership from any and all claims, demands, damages, and causes of action for personal injury, death, or property damage arising out of or related to the test drive, including claims arising from the ordinary negligence of the Dealership.

9. Indemnification. To the fullest extent permitted by law, I agree to defend, indemnify, and hold harmless the Dealership from and against any and all claims, liabilities, damages, losses, costs, and expenses, including reasonable attorneys' fees, arising out of or related to the test drive or my breach of this Agreement, including claims brought by passengers or other third parties.

10. Governing Law and Enforcement. This Agreement is governed by the laws of the state in which the Dealership is located. I agree to pay the reasonable attorneys' fees and costs the Dealership incurs in enforcing this Agreement. If any provision is held unenforceable, it will be enforced to the maximum extent permitted and the remaining provisions will remain in full effect.

11. Electronic Signature. I agree that my electronic signature is legally binding and has the same effect as my handwritten signature, and that this is the entire agreement regarding the test drive.

BY SIGNING BELOW, I ACKNOWLEDGE THAT I HAVE READ AND UNDERSTAND THIS AGREEMENT, THAT I AM ACCEPTING FULL RESPONSIBILITY FOR THE VEHICLE AND GIVING UP CERTAIN LEGAL RIGHTS, AND THAT I AM SIGNING VOLUNTARILY.
`;

export function renderTestDriveDisclosure(dealershipName: unknown): string {
  const name = String(dealershipName ?? '').replace(/\s+/g, ' ').trim() || 'the Dealership';
  const rendered = TEST_DRIVE_DISCLOSURE_TEMPLATE.split(TEST_DRIVE_DISCLOSURE_PLACEHOLDER).join(name);
  if (rendered.length > TEST_DRIVE_DISCLOSURE_MAX_CHARS) {
    throw new Error('The test drive disclosure is longer than the stored limit.');
  }
  return rendered;
}

export function currentTestDriveDisclosure(dealershipName: unknown) {
  return {
    version: TEST_DRIVE_DISCLOSURE_VERSION,
    text: renderTestDriveDisclosure(dealershipName),
  };
}
