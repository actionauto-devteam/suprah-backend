
import { readFileSync } from 'fs';
import { join } from 'path';
import { Types } from 'mongoose';
import { ApiError } from '../../src/utils/ApiError';
import {
  SIGNED_CONFIRM_REQUIRED_MESSAGE,
  assertSignedConfirmed,
  buildSignedConfirmation,
  parseFmConfirmed,
  signedConfirmationDTO,
  signedConfirmationMeta,
  signedConfirmationSentence,
} from '../../src/services/dealDesk/signedConfirmation';

const erik = { id: '64b0000000000000000000e1', name: 'Erik Schofield' };
const steena = { id: '64b0000000000000000000e2', name: 'Steena Berry' };

describe('FM confirmation on Mark Signed', () => {
  test('the flag is optional on the wire, and only an explicit false is refused', () => {
    expect(parseFmConfirmed(undefined)).toBeUndefined();
    expect(parseFmConfirmed(null)).toBeUndefined();
    expect(assertSignedConfirmed(undefined)).toBe(false);
    expect(assertSignedConfirmed(true)).toBe(true);
    expect(assertSignedConfirmed('true')).toBe(true);
    expect(() => assertSignedConfirmed(false)).toThrow(SIGNED_CONFIRM_REQUIRED_MESSAGE);
    try {
      assertSignedConfirmed(false);
    } catch (err) {
      expect((err as ApiError).statusCode).toBe(400);
    }
  });

  test('records who confirmed and when, with the assigned FM', () => {
    const at = new Date('2026-12-29T20:00:00Z');
    const record = buildSignedConfirmation({ actor: erik, financeManager: erik, at });
    expect(String(record.confirmedBy.id)).toBe(erik.id);
    expect(record.confirmedBy.id).toBeInstanceOf(Types.ObjectId);
    expect(record.confirmedBy.name).toBe('Erik Schofield');
    expect(record.confirmedAt).toBe(at);
    expect(String(record.financeManager?.id)).toBe(erik.id);
    expect(record.onBehalf).toBe(false);
    expect(signedConfirmationSentence(record)).toBe(' Confirmed by Erik Schofield.');
  });

  test('records a confirmation made for another FM', () => {
    const record = buildSignedConfirmation({ actor: steena, financeManager: erik });
    expect(record.confirmedBy.name).toBe('Steena Berry');
    expect(record.financeManager?.name).toBe('Erik Schofield');
    expect(record.onBehalf).toBe(true);
    expect(signedConfirmationSentence(record)).toBe(' Confirmed by Steena Berry for Finance Manager Erik Schofield.');
  });

  test('audit meta and API shape', () => {
    const record = buildSignedConfirmation({ actor: steena, financeManager: erik });
    const meta = signedConfirmationMeta(record);
    expect(meta).toMatchObject({ fmConfirmed: true, confirmedByName: 'Steena Berry', confirmedFmName: 'Erik Schofield', confirmedOnBehalf: true });
    expect(signedConfirmationMeta(null)).toEqual({});
    const dto = signedConfirmationDTO(record);
    expect(dto).toMatchObject({ confirmedBy: { id: steena.id, name: 'Steena Berry' }, financeManager: { id: erik.id, name: 'Erik Schofield' }, onBehalf: true });
    expect(signedConfirmationDTO(undefined)).toBeNull();
    expect(signedConfirmationDTO(null)).toBeNull();
  });

  test('no FM on the record when none is known', () => {
    const record = buildSignedConfirmation({ actor: erik, financeManager: null });
    expect(record.financeManager).toBeUndefined();
    expect(signedConfirmationSentence(record)).toBe(' Confirmed by Erik Schofield.');
  });
});

describe('Mark Signed wiring', () => {
  const controller = readFileSync(join(__dirname, '../../src/controllers/dealDesk.controller.ts'), 'utf8');
  const model = readFileSync(join(__dirname, '../../src/models/DealDeskDeal.model.ts'), 'utf8');
  const serialize = readFileSync(join(__dirname, '../../src/services/dealDesk/serialize.ts'), 'utf8');

  test('changeStage accepts the confirmation, stores it on the deal, and logs it on the Signed event', () => {
    expect(controller).toContain('fmConfirmed: z.union([z.boolean(), z.string()]).optional()');
    expect(controller).toContain('confirmedFmId: z.string().trim().max(40).optional()');
    expect(controller).toContain('signedSet.signedConfirmation = confirmation;');
    expect(controller).toContain('...signedConfirmationMeta(confirmation) }');
    expect(controller).toContain('${signedConfirmationSentence(confirmation)}');
  });

  test('a picked FM only fills an empty FM and never replaces the assigned one', () => {
    expect(controller).toContain('if (!deal.financeManager?.id) signedSet.financeManager = { id: picked._id, name: confirmedFm.name };');
  });

  test('an FM who signs a deal assigned to someone else takes the signing credit', () => {
    expect(controller).toContain('signingFinanceManagerOverride(deal, actor, roles)');
    expect(controller).toContain("logEvent(updated, actor, 'fm_signed_override'");
  });

  test('the confirmation adds no DealersCloud write and no customer text', () => {
    const start = controller.indexOf('const fmConfirmed = to === ');
    const block = controller.slice(start, controller.indexOf('const liveFrom', start));
    expect(block).not.toMatch(/sendSms|customerText|Text\(/i);
  });

  test('model stores the confirmation and the deal detail returns it', () => {
    expect(model).toContain('signedConfirmation: {');
    expect(serialize).toContain('signedConfirmation: signedConfirmationDTO(plain.signedConfirmation)');
  });
});
