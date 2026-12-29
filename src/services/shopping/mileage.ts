import { ApiError } from '../../utils/ApiError';

export interface MileageCheckInput {
  proposedMiles: number;
  lastKnownMiles: number;
  lastKnownAt: Date | null;
  now: Date;
  maxImplausibleJumpMiles: number;
  staffCorrection: boolean;
}

export interface MileageCheckResult {
  miles: number;
  implausibleJump: boolean;
}

export function parseMileage(value: unknown): number {
  const miles = typeof value === 'string' ? Number(value.replace(/[,\s]/g, '')) : Number(value);
  if (!Number.isFinite(miles) || miles < 0 || miles > 2_000_000) {
    throw new ApiError(400, 'Enter the current odometer reading as a whole number of miles.');
  }
  return Math.round(miles);
}

export function checkMileageConfirmation(input: MileageCheckInput): MileageCheckResult {
  const miles = parseMileage(input.proposedMiles);
  if (!input.staffCorrection && miles < input.lastKnownMiles) {
    throw new ApiError(
      400,
      'The odometer reading is lower than the last known mileage. Ask the dealership to correct it if the last reading was wrong.',
    );
  }
  const jump = miles - input.lastKnownMiles;
  const implausibleJump = jump > input.maxImplausibleJumpMiles;
  return { miles, implausibleJump };
}

export function mileageConfirmationFresh(
  confirmedAt: Date | null | undefined,
  maxAgeDays: number,
  now: Date,
): boolean {
  if (!confirmedAt) return false;
  const ageMs = now.getTime() - new Date(confirmedAt).getTime();
  return ageMs >= 0 && ageMs <= maxAgeDays * 24 * 60 * 60 * 1000;
}
